'use strict';

// Observe Arena's original Markdown in the page world. Copy is a fallback.
(() => {
  const maxReplyLength = 180000;
  const maxEventLength = 1024 * 1024;
  // A cloned stream can read ahead of Arena. Bound that backlog separately
  // from parser state so ordinary long-lived connections can carry many turns.
  const maxCloneBytes = 16 * 1024 * 1024;
  const maxSavedReplies = 8;
  const maxMediaParts = 20;
  const textEvents = new Set(['start-step','finish-step','reasoning-start','reasoning-delta','reasoning-end','message-metadata']);
  const orderedId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
  const mediaHash = /^[\w-]{43}$/;
  const toolId = /^[A-Za-z0-9_-]{1,100}$/;
  const mediaKinds = new Map([['generate_image','image'],['add_voice','audio'],['generate_speech','audio']]);
  const replies = new Map();
  const dispatches = new Map();
  const submissions = [];
  const choices = [];
  let chatPath;
  let readers = 0, cursor = 0, discardedAt = 0, discardedSubmissionAt = 0;

  function currentChat() {
    const path = /^\/agent\/([A-Za-z0-9_-]+)\/?$/.exec(location.pathname)?.[1];
    if (path !== chatPath) {
      replies.clear();
      dispatches.clear();
      submissions.length = 0;
      choices.length = 0;
      chatPath = path;
    }
    return path;
  }

  function rememberDispatch(id) {
    if (dispatches.has(id)) return;
    if (dispatches.size === maxSavedReplies) dispatches.delete(dispatches.keys().next().value);
    dispatches.set(id,{cursor:++cursor,started:false});
  }

  function replyEntry(id) {
    if (!replies.has(id)) {
      if (replies.size === maxSavedReplies) {
        const oldest = replies.keys().next().value;
        discardedAt = replies.get(oldest).startedAt;
        replies.delete(oldest);
      }
      replies.set(id,{streams:new Map(),pending:new Map(),media:new Map(),mediaPending:new Map(),settled:undefined,
        epoch:0,interruptedAt:0,mediaInterruptedAt:0,startedAt:++cursor});
    }
    return replies.get(id);
  }

  function rememberReply(id, text, observation, plain, inputId) {
    const reply = replies.get(id);
    const epoch = reply?.pending.get(observation);
    if (!epoch) return;
    const {streams,pending} = reply;
    pending.delete(observation);
    const previous = streams.get(observation);
    streams.set(observation,{text:!previous || previous.text === text ? text : null,epoch,
      inputId:!previous || previous.inputId === inputId ? inputId : undefined,
      plain:plain && (!previous || previous.plain)});
  }

  function finishObservation(observation, valid) {
    for (const reply of replies.values()) {
      const media = reply.media.get(observation);
      const mediaPending = reply.mediaPending.get(observation);
      reply.mediaPending.delete(observation);
      reply.media.delete(observation);
      if (mediaPending || media && !valid)
        reply.mediaInterruptedAt = Math.max(reply.mediaInterruptedAt,mediaPending ?? media.epoch);
      if (media && valid) {
        const settled = reply.settledMedia;
        reply.settledMedia = {snapshot:settled && settled.snapshot !== media.snapshot ? 'conflict' : media.snapshot,
          epoch:Math.max(settled?.epoch ?? 0,media.epoch)};
      }
      const unfinished = reply.pending.get(observation);
      if (unfinished) {
        reply.pending.delete(observation);
        reply.interruptedAt = Math.max(reply.interruptedAt,unfinished);
      }
      const proof = reply.streams.get(observation);
      if (!reply.streams.delete(observation)) continue;
      if (valid && !unfinished) {
        const settled = reply.settled;
        reply.settled = {text:!settled || settled.text === proof.text ? proof.text : null,
          inputId:!settled || settled.inputId === proof.inputId ? proof.inputId : undefined,
          epoch:Math.max(settled?.epoch ?? 0,proof.epoch),plain:proof.plain && (!settled || settled.plain)};
      }
    }
  }

  function mediaCandidates(values) {
    if (!Array.isArray(values) || !values.length || values.length > maxMediaParts) return null;
    const hashes = values.map((value,index)=>value?.index === index && typeof value.hash === 'string' &&
      mediaHash.test(value.hash) ? value.hash : null);
    return hashes.every(Boolean) && new Set(hashes).size === hashes.length ? hashes : null;
  }

  function mediaChunk(turn, chunk) {
    if (typeof chunk.toolCallId !== 'string' || !toolId.test(chunk.toolCallId)) return;
    if (chunk.type === 'tool-input-available' && mediaKinds.has(chunk.toolName)) {
      if (turn.tools.size < maxMediaParts) turn.tools.set(chunk.toolCallId,{tool:chunk.toolName,kind:mediaKinds.get(chunk.toolName)});
      else turn.mediaInvalid = true;
    } else if (chunk.type === 'tool-output-available' && chunk.preliminary !== true) {
      const tool = turn.tools.get(chunk.toolCallId);
      if (tool) tool.output = chunk.output;
    }
  }

  function saveMedia(turn, parts, complete, observation) {
    const reply = replies.get(turn.id), epoch = reply?.mediaPending.get(observation);
    if (!epoch) return;
    reply.mediaPending.delete(observation);
    const cards = [], images = [], audio = [];
    let invalid = turn.mediaInvalid;
    for (const [callId,{tool,kind,output}] of turn.tools) {
      if (complete && output?.status === 'success') {
        if (typeof output.hash === 'string' && mediaHash.test(output.hash)) (kind === 'image' ? images : audio).push(output.hash);
        else invalid = true;
        continue;
      }
      if (complete && !output) invalid = true;
      if (complete || tool === 'generate_speech' || output?.status !== 'awaiting_user_response') continue;
      const hashes = mediaCandidates(output.candidates);
      if (hashes && (kind !== 'audio' || hashes.length >= 2)) cards.push({tool,kind,callId,hashes});
      else invalid = true;
    }
    if (!turn.inputId || invalid) {
      reply.mediaInterruptedAt = Math.max(reply.mediaInterruptedAt,epoch);
      return;
    }
    if (!cards.length && !images.length && !audio.length) {
      if (reply.settledMedia || reply.media.size) reply.mediaInterruptedAt = Math.max(reply.mediaInterruptedAt,epoch);
      return;
    }
    if (new Set(images).size !== images.length || new Set(audio).size !== audio.length) {
      reply.mediaInterruptedAt = Math.max(reply.mediaInterruptedAt,epoch);
      return;
    }
    const serialized = JSON.stringify({inputId:turn.inputId,source:parts.map(part=>part.text).join(''),complete,cards,images,audio});
    const previous = reply.media.get(observation);
    reply.media.set(observation,{snapshot:previous && previous.snapshot !== serialized ? 'conflict' : serialized,epoch});
  }

  function readReplyEvents(observation) {
    const records = new Map();
    let highest, turn, inputId, buffer = '', skipLF = false, type = '', data = [], dataLength = 0, recordsLength = 0;

    function record(entry) {
      const seq = entry?.seq_num;
      if (!Number.isSafeInteger(seq) || seq < 0) throw Error('Invalid Arena sequence');
      const serialized = JSON.stringify(entry);
      if (records.has(seq)) {
        if (records.get(seq) !== serialized) throw Error('Conflicting Arena sequence');
        return;
      }
      if (seq <= highest) throw Error('Out-of-order Arena sequence');
      if (seq !== highest + 1) turn = inputId = undefined;
      if (serialized.length > maxEventLength) throw Error('Oversized Arena record');
      while (recordsLength + serialized.length > maxEventLength) {
        const first = records.keys().next().value;
        recordsLength -= records.get(first).length;
        records.delete(first);
      }
      records.set(seq,serialized);
      recordsLength += serialized.length;
      highest = seq;

      if (typeof entry.body !== 'string' || entry.headers?.some(([key,value]) => key === '' && value === 'trim')) {
        turn = inputId = undefined;
        return;
      }
      const chunk = JSON.parse(entry.body)?.data;
      const kind = chunk?.type;
      if (kind === 'data-agent-dispatch') {
        const id = chunk.data?.inputId;
        inputId = typeof id === 'string' && orderedId.test(id) ? id : undefined;
        if (inputId) rememberDispatch(inputId);
      }
      if (kind === 'start') {
        turn = typeof chunk.messageId === 'string' && chunk.messageId
          ? {id:chunk.messageId,inputId,parts:new Map(),tools:new Map(),length:0,recordsLength:serialized.length,plain:true} : undefined;
        inputId = undefined;
        if (turn) {
          const dispatch = dispatches.get(turn.inputId);
          if (dispatch) dispatch.started = true;
          const reply = replyEntry(turn.id);
          reply.pending.set(observation,++reply.epoch);
          if (turn.inputId || reply.mediaInputId) {
            if (reply.mediaInputId && turn.inputId && reply.mediaInputId !== turn.inputId) reply.inputConflict = true;
            reply.mediaInputId ??= turn.inputId;
            reply.mediaPending.set(observation,reply.epoch);
          }
        }
        return;
      }
      if (!turn) return;
      turn.recordsLength += serialized.length;
      if (typeof kind !== 'string' || turn.recordsLength > maxEventLength) {
        turn = undefined;
        return;
      }
      if (kind === 'finish') {
        const parts = [...turn.parts.values()];
        if (chunk.messageMetadata?.nodeId === turn.id && typeof chunk.messageMetadata.pending === 'boolean' &&
            parts.every(part=>part.ended)) saveMedia(turn,parts,!chunk.messageMetadata.pending,observation);
        if (chunk.messageMetadata?.nodeId === turn.id && chunk.messageMetadata.pending === false &&
            parts.length && parts.every(part=>part.ended)) {
          rememberReply(turn.id,parts.map(part=>part.text).join(''),observation,turn.plain,turn.inputId);
        }
        turn = undefined;
      } else if (kind === 'abort' || kind === 'error') {
        turn = undefined;
      } else if (kind === 'text-start') {
        if (typeof chunk.id !== 'string' || !chunk.id || turn.parts.has(chunk.id)) turn = undefined;
        else turn.parts.set(chunk.id,{text:'',ended:false});
      } else if (kind === 'text-delta' || kind === 'text-end') {
        const part = turn.parts.get(chunk.id);
        if (!part || part.ended) turn = undefined;
        else if (kind === 'text-end') part.ended = true;
        else if (typeof chunk.delta !== 'string' || turn.length + chunk.delta.length > maxReplyLength)
          turn = undefined;
        else {
          part.text += chunk.delta;
          turn.length += chunk.delta.length;
        }
      } else if (!textEvents.has(kind)) {
        turn.plain = false;
        mediaChunk(turn,chunk);
      }
    }

    function readLine(line) {
      if (line.length > maxEventLength) throw Error('Oversized Arena event line');
      if (!line) {
        if (type === 'batch' && data.length) {
          const entries = JSON.parse(data.join('\n')).records;
          if (!Array.isArray(entries)) throw Error('Invalid Arena batch');
          for (const entry of entries) record(entry);
        }
        type = '';
        data = [];
        dataLength = 0;
      } else if (line.startsWith('event:')) type = line.slice(6).replace(/^ /,'');
      else if (line.startsWith('data:')) {
        dataLength += line.length;
        if (dataLength > maxEventLength) throw Error('Oversized Arena event');
        data.push(line.slice(5).replace(/^ /,''));
      }
    }

    return function readText(text) {
      if (!text) return;
      if (skipLF && text.startsWith('\n')) text = text.slice(1);
      skipLF = text.endsWith('\r');
      const input = buffer + text;
      let offset = 0;
      for (const newline of input.matchAll(/\r\n?|\n/g)) {
        readLine(input.slice(offset,newline.index));
        offset = newline.index + newline[0].length;
      }
      buffer = input.slice(offset);
      if (buffer.length > maxEventLength) throw Error('Oversized Arena event line');
    };
  }

  async function observe(response, chat) {
    if (readers >= 2 || currentChat() !== chat || !response.ok || response.redirected ||
        !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') || '') || !response.body) return;
    const reader = response.clone().body.getReader();
    const decoder = new TextDecoder('utf-8',{fatal:true});
    const observation = {};
    const readText = readReplyEvents(observation);
    let bytes = 0, valid = true;
    readers++;
    try {
      while (currentChat() === chat) {
        const next = await reader.read();
        if (currentChat() !== chat) break;
        bytes += next.value?.byteLength ?? 0;
        if (bytes > maxCloneBytes) break;
        try {
          readText(decoder.decode(next.value,{stream:!next.done}));
        } catch {
          valid = false;
          break;
        }
        if (next.done) break;
      }
    } finally {
      readers--;
      finishObservation(observation,valid);
      // Cancel only the diagnostic branch. The page can continue reading its own body.
      void reader.cancel().catch(()=>{});
    }
  }

  async function submissionAck(response) {
    if (!response.ok || response.redirected) return {status:'rejected'};
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '') || !response.body)
      return {status:'unobserved'};
    const decoder = new TextDecoder('utf-8',{fatal:true});
    let reader, body = '', bytes = 0;
    try {
      reader = response.clone().body.getReader();
      for (;;) {
        const next = await reader.read();
        bytes += next.value?.byteLength ?? 0;
        if (bytes > 4096) return {status:'unobserved'};
        body += decoder.decode(next.value,{stream:!next.done});
        if (next.done) break;
      }
      const ack = JSON.parse(body);
      if (ack?.ok === false) return {status:'rejected'};
      if (ack?.ok === true && Number.isSafeInteger(ack.seq) && ack.seq >= 0) return {seq:ack.seq};
      return {status:'unobserved'};
    } catch {
      return {status:'unobserved'};
    } finally {
      if (reader) void reader.cancel().catch(()=>{});
    }
  }

  function observeSubmission(promise, body, chat) {
    if (typeof body !== 'string' || body.length > maxEventLength) return;
    const {kind,payload} = JSON.parse(body) ?? {};
    const msg = payload?.message;
    if (kind !== 'message' || payload?.trigger !== 'submit-message' || payload.chatId !== 'agent-runner:'+chat ||
        msg?.role !== 'user' || typeof msg.id !== 'string' || !orderedId.test(msg.id) ||
        msg.id !== payload.messageId || !Array.isArray(msg.parts)) return;
    if (msg.parts.length === 1 && msg.parts[0]?.type === 'data-tool-results') {
      observeChoices(promise,msg.id,msg.parts[0].data);
      return;
    }
    const parts = msg.parts.filter(part=>part?.type === 'text');
    const source = parts[0]?.text;
    if (parts.length !== 1 || typeof source !== 'string' || source.length > maxReplyLength) return;
    const receipt = /(?:^|\r?\n)(Bridge delivery [a-f0-9]{32})$/.exec(source)?.[1];
    if (!receipt) return;
    if (submissions.length === maxSavedReplies) discardedSubmissionAt = submissions.shift().startedAt;
    const entry = {id:msg.id,receipt,source,startedAt:++cursor,result:{status:'pending'}};
    submissions.push(entry);
    void promise.then(submissionAck).then(result=>{entry.result=result;},()=>{entry.result={status:'rejected'};});
  }

  function observeChoices(promise, inputId, results) {
    if (!Array.isArray(results) || !results.length || results.length > maxMediaParts) return;
    const picked = [];
    const targets = new Set();
    for (const result of results) {
      const {requestNodeId,tool,toolCallId,output} = result ?? {};
      const method = output?.selection_method, index = output?.selected_index;
      if (typeof requestNodeId !== 'string' || !orderedId.test(requestNodeId) ||
          typeof toolCallId !== 'string' || !toolId.test(toolCallId)) continue;
      targets.add(requestNodeId);
      if (!mediaKinds.has(tool) || output?.status !== 'completed' ||
          !['user','skip'].includes(method)) continue;
      const hashes = mediaCandidates(output.candidates);
      if (!hashes || !Number.isInteger(index) || index < 0 || index >= hashes.length) continue;
      picked.push({requestNodeId,tool,callId:toolCallId,hashes,answer:{inputId,method,index}});
    }
    if (!targets.size) return;
    const exactTargets = results.every(result=>typeof result?.requestNodeId==='string' && orderedId.test(result.requestNodeId) &&
      typeof result.toolCallId==='string' && toolId.test(result.toolCallId));
    const entry = {picked,targets:exactTargets ? targets : new Set(),inputId,startedAt:++cursor,accepted:false};
    if (choices.length === maxMediaParts) choices.shift();
    choices.push(entry);
    void promise.then(submissionAck).then(result=>{entry.accepted=Number.isSafeInteger(result.seq);},()=>{});
  }

  function observeFetch() {
    const fetch = window.fetch;
    window.fetch = function(input, init) {
      const promise = Reflect.apply(fetch,this,arguments);
      try {
        const chat = currentChat();
        if (chat) {
          const request = input instanceof Request ? input : null;
          const method = init?.method ?? request?.method ?? 'GET';
          const url = new URL(request ? request.url : input,location.href);
          if (url.origin === location.origin) {
            const verb = String(method).toUpperCase();
            if (verb === 'GET' && url.pathname === '/api/chat/' + chat + '/events')
              void promise.then(response=>observe(response,chat)).catch(()=>{});
            if (verb === 'POST' && url.pathname === '/api/chat/' + chat + '/input')
              observeSubmission(promise,init?.body,chat);
          }
        }
      } catch {}
      return promise;
    };
  }

  let capturingReply = false;
  let clickingCopy = false;
  function readCopy(row, submitted = false) {
    if (capturingReply) return;
    const content = '.prose,.markdown,[data-message-content],[data-testid="message-content"],pre,code,blockquote,details,form,[contenteditable],[inert],[aria-hidden="true"]';
    const buttons = Array.from(row.querySelectorAll('button[aria-label="Copy" i]')).filter(button =>
      button.closest('[id^="chat-message-"]') === row && !button.closest(content) && !button.matches(':disabled,[aria-disabled="true"]') &&
      button.checkVisibility({checkOpacity:!submitted,checkVisibilityCSS:true}));
    if (buttons.length !== 1 || !navigator.clipboard) return;
    const clipboard = navigator.clipboard;
    const previous = Object.getOwnPropertyDescriptor(clipboard, 'writeText');
    const previousWrite = submitted ? Object.getOwnPropertyDescriptor(clipboard, 'write') : undefined;
    const previousCommand = submitted ? Object.getOwnPropertyDescriptor(document, 'execCommand') : undefined;
    const originalChildren = submitted ? new Set(document.body.children) : null;
    const written = [];
    let legacyInstalled = false, writeInstalled = false;
    const restore = () => {
      if (previous) Object.defineProperty(clipboard, 'writeText', previous);
      else delete clipboard.writeText;
      if (writeInstalled) {
        if (previousWrite) Object.defineProperty(clipboard, 'write', previousWrite);
        else delete clipboard.write;
      }
      if (legacyInstalled) {
        if (previousCommand) Object.defineProperty(document, 'execCommand', previousCommand);
        else delete document.execCommand;
      }
      capturingReply = false;
    };
    try {
      Object.defineProperty(clipboard, 'writeText', {
        configurable:true,
        value:async text => { if (typeof text === 'string') written.push(text); }
      });
    } catch { return; }
    if (submitted) {
      try {
        // Unrecognized ClipboardItem writes fail closed without touching the clipboard.
        Object.defineProperty(clipboard, 'write', {configurable:true,value:async()=>{written.push(null);}});
        writeInstalled = true;
        Object.defineProperty(document, 'execCommand', {
          configurable:true,
          value: command => {
            if (command !== 'copy') return false;
            // Arena's legacy Copy selects a newly attached, single-text span.
            // Read that exact text and never execute the system copy command.
            const selection = document.getSelection();
            const span = selection?.anchorNode;
            if (!(span instanceof HTMLSpanElement) || span.parentElement !== document.body ||
                originalChildren.has(span) || span.childNodes.length !== 1 ||
                span.firstChild.nodeType !== Node.TEXT_NODE || selection.rangeCount !== 1 ||
                selection.focusNode !== span) return false;
            const range = selection.getRangeAt(0);
            if (range.startOffset !== 0 || range.endOffset !== 1) return false;
            written.push(span.textContent);
            return true;
          }
        });
        legacyInstalled = true;
      } catch { restore(); return; }
    }
    capturingReply = true;
    clickingCopy = true;
    try {
      buttons[0].click();
    } finally {
      clickingCopy = false;
      // Only an immediate Copy is a source. Keep the stub through the first
      // microtask if an updated control defers the write instead.
      if (written.length) restore();
      else queueMicrotask(restore);
    }
    if (written.length === 1 && typeof written[0] === 'string' && written[0].length <= maxReplyLength) return written[0];
  }

  function visibleReplies() {
    const message = '[data-agent-transcript-message="true"][id^="chat-message-"]';
    // Arena can keep the previous conversation mounted after changing routes.
    return Array.from(document.querySelectorAll(message)).filter(row =>
      row.getClientRects().length && row.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
  }

  function streamEvidence(id, requirePlain = false, inputId) {
    const reply = replies.get(id);
    if (!reply) return {status:'unobserved'};
    const candidates = [reply.settled,...reply.streams.values()].filter(Boolean);
    const source = candidates[0]?.text;
    if (candidates.some(proof=>proof.text === null || proof.text !== source)) return {status:'conflict'};
    if (reply.pending.size || !candidates.some(proof=>proof.epoch > reply.interruptedAt)) return {status:'incomplete'};
    if (requirePlain && candidates.some(proof=>!proof.plain)) return {status:'rich'};
    if (inputId && !candidates.some(proof=>proof.inputId === inputId && proof.epoch > reply.interruptedAt))
      return {status:'unobserved'};
    return {source,origin:'stream'};
  }

  function sentEvidence(after, receipt) {
    if (!Number.isSafeInteger(after) || after < discardedSubmissionAt ||
        typeof receipt !== 'string' || !/^Bridge delivery [a-f0-9]{32}$/.test(receipt)) return {status:'unobserved'};
    const matches = submissions.filter(entry=>entry.startedAt > after && entry.receipt === receipt);
    if (!matches.length) return {status:'unobserved'};
    const {id,source} = matches[0];
    const sequences = new Set(matches.map(entry=>entry.result.seq).filter(Number.isSafeInteger));
    if (matches.some(entry=>entry.id !== id || entry.source !== source) || sequences.size > 1) return {status:'conflict'};
    if (matches.some(entry=>entry.result.status === 'pending')) return {status:'pending'};
    if (sequences.size) return {id,source,seq:[...sequences][0],origin:'send'};
    return {status:matches.some(entry=>entry.result.status === 'rejected') ? 'rejected' : 'unobserved'};
  }

  function mediaEvidence(id) {
    const reply = replies.get(id);
    if (!reply) return {status:'unobserved'};
    if (reply.inputConflict) return {status:'conflict',id,inputId:reply.mediaInputId};
    const candidates = [reply.settledMedia,...reply.media.values()].filter(Boolean);
    const snapshots = new Set(candidates.map(entry=>entry.snapshot));
    if (reply.mediaPending.size || reply.mediaInterruptedAt && !candidates.some(entry=>entry.epoch > reply.mediaInterruptedAt))
      return {id,inputId:reply.mediaInputId,status:'incomplete'};
    if (!snapshots.size) return {status:'unobserved'};
    if (snapshots.size !== 1 || snapshots.has('conflict')) return {status:'conflict',id,inputId:reply.mediaInputId};
    const proof = JSON.parse([...snapshots][0]);
    for (const card of proof.cards) {
      const matches = choices.filter(entry=>entry.accepted).flatMap(entry=>entry.picked).filter(picked=>
        picked.requestNodeId === id && picked.tool === card.tool && picked.callId === card.callId &&
        picked.hashes.length === card.hashes.length && card.hashes.every((hash,index)=>hash === picked.hashes[index]));
      const answers = new Set(matches.map(picked=>JSON.stringify(picked.answer)));
      if (answers.size > 1) return {status:'conflict',id,inputId:reply.mediaInputId};
      if (matches.length) card.answer = matches[0].answer;
    }
    return {id,...proof,origin:'media'};
  }

  function queryStream(event) {
    if (event.target !== document || typeof event.detail !== 'string' || event.detail.length > 350) return;
    let request;
    try { request = JSON.parse(event.detail); } catch { return; }
    if (typeof request?.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(request.nonce)) return;
    const {nonce,chat,id,after,echo,exactInput,submission,mediaId,mediaFor,dispatchFor,inputFor,choiceFor} = request;
    let answer = {status:'unobserved'};
    if (chat && chat === currentChat()) {
      if (typeof dispatchFor === 'string' && Number.isSafeInteger(after)) {
        const dispatch = dispatches.get(dispatchFor);
        if (dispatch && dispatch.cursor > after) answer = {phase:dispatch.started ? 'started' : 'dispatched'};
      } else if (typeof choiceFor === 'string' && Number.isSafeInteger(after)) {
        const matches = new Set(choices.filter(choice=>choice.accepted && choice.startedAt > after &&
          choice.targets.size===1 && choice.targets.has(choiceFor)).map(choice=>choice.inputId));
        if (matches.size===1) answer = {inputId:matches.values().next().value};
      } else if (typeof inputFor === 'string' && typeof id === 'string' && Number.isSafeInteger(after)) {
        const reply = replies.get(id);
        if (reply && reply.startedAt > after && !reply.inputConflict && reply.mediaInputId === inputFor)
          answer = {matched:true};
      } else if (typeof mediaId === 'string') answer = mediaEvidence(mediaId);
      else if (typeof mediaFor === 'string' && Number.isSafeInteger(after) && after >= discardedAt) {
        const matches = [...replies].filter(([,reply])=>reply.startedAt > after).map(([id])=>mediaEvidence(id))
          .filter(proof=>proof.inputId === mediaFor);
        if (matches.length === 1) answer = matches[0];
      } else if (submission !== undefined) answer = sentEvidence(after,submission);
      else if (typeof id === 'string') answer = streamEvidence(id,true);
      else if (after === undefined) answer = {cursor};
      else if (Number.isSafeInteger(after) && after >= discardedAt && typeof echo === 'string' && orderedId.test(echo)) {
        // Live Arena message IDs are UUIDv7. Backfilled starts older than the
        // verified submission cannot be its reply, even on a new connection.
        const fresh = [...replies].filter(([key,reply])=>reply.startedAt > after &&
          (!exactInput || !reply.inputConflict && reply.mediaInputId === echo) &&
          orderedId.test(key) && key.slice(0,13).toLowerCase() > echo.slice(0,13).toLowerCase());
        if (fresh.length === 1) {
          const proof = streamEvidence(fresh[0][0],true,exactInput ? echo : undefined);
          if (proof.source) answer = {id:fresh[0][0],...proof};
        }
      }
    }
    document.dispatchEvent(new CustomEvent('arena-harness-stream-result',{detail:JSON.stringify({nonce,...answer})}));
  }

  function captureReply(event) {
    const row = event.target;
    const messages = visibleReplies();
    const submitted = event.type === 'arena-harness-check-submitted';
    const streamHistory = event.type === 'arena-harness-check-stream';
    const historical = submitted || streamHistory || event.type === 'arena-harness-check-history';
    const streamOnly = streamHistory || event.type === 'arena-harness-confirm-stream';
    const copyOnly = submitted || event.type === 'arena-harness-check-history' || event.type === 'arena-harness-confirm-copy';
    const path = currentChat();
    if (clickingCopy || typeof event.detail !== 'string' || !/^[a-f0-9-]{36}$/.test(event.detail) ||
        !(row instanceof HTMLElement) || !messages.includes(row) ||
        !historical && row !== messages.at(-1) ||
        row.id !== 'chat-message-' + row.dataset.chatMessageId) return;
    const id = row.dataset.chatMessageId;
    const identities = [row.id,row.dataset.chatMessageId,row.dataset.messageId].filter(Boolean).map(CSS.escape);
    const selector = identities.map(id => '#'+id+',[data-chat-message-id="'+id+'"],[data-message-id="'+id+'"]').join(',');
    if (document.querySelectorAll(selector).length !== 1) return;

    const evidence = streamEvidence(id);
    let result;
    if ((!historical || streamOnly) && evidence.status && evidence.status !== 'unobserved') result = evidence;
    else if (!copyOnly && evidence.origin || streamOnly) result = evidence;
    else {
      const copy = readCopy(row, submitted);
      if (copy !== undefined) result = {source:copy,origin:'copy'};
    }
    const latest = visibleReplies();
    if (path !== currentChat() || !row.isConnected || !latest.includes(row) ||
        !historical && row !== latest.at(-1) ||
        row.dataset.chatMessageId !== id || row.id !== 'chat-message-' + id ||
        document.querySelectorAll(selector).length !== 1) return;
    if (result) {
      row.dispatchEvent(new CustomEvent('arena-harness-reply-source', {
        detail:JSON.stringify({nonce:event.detail,...result})
      }));
    }
  }
  for (const action of ['read-reply','check-history','check-submitted','check-stream','confirm-stream','confirm-copy'])
    document.addEventListener('arena-harness-'+action,captureReply);
  document.addEventListener('arena-harness-query-stream',queryStream);
  try { observeFetch(); } catch {}
})();
