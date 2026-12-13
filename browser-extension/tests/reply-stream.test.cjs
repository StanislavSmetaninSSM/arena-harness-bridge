'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { setImmediate: nextTick } = require('node:timers/promises');

const script = fs.readFileSync(path.join(__dirname, '..', 'raw-reply.js'), 'utf8');
const chat = '01a208ba-6a97-7f33-a43b-54e243e46e49';
const otherChat = '01a208d3-6a49-73de-a589-80689e7ad929';
const message = '01a20904-1504-7264-b526-dfefcb99e51a';
const endpoint = '/api/chat/' + chat + '/events';
const raw = '## Markdown 🪜\n\n```json\n' + String.raw`{"path":"D:\\Arena\\probe.txt","quote":"\"demo\""}` + '\n```';

const event = (seq_num, type, fields = {}) => ({seq_num, body:JSON.stringify({data:{type,...fields}})});
const start = (id = message) => event(10, 'start', {messageId:id});
const begin = (seq, id = 'part') => event(seq, 'text-start', {id});
const delta = (seq, text, id = 'part') => event(seq, 'text-delta', {id,delta:text});
const end = (seq, id = 'part') => event(seq, 'text-end', {id});
const finish = (seq, id = message) => event(seq, 'finish', {messageMetadata:{nodeId:id,pending:false}});
const records = [start(), begin(11), delta(12,raw), end(13), finish(14)];
const batch = (items, newline = '\n') => 'event: batch' + newline + 'data: ' +
  JSON.stringify({records:items}) + newline + newline;

test('reply progress is fresh and belongs to the exact dispatched request',async()=>{
  const page=fixture();
  const dispatch=event(9,'data-agent-dispatch',{data:{inputId:otherChat}});
  const after=page.query({chat}).cursor;
  await page.read(batch([dispatch]));
  assert.equal(page.query({chat,after,dispatchFor:otherChat}).phase,'dispatched');
  assert.equal(page.query({chat,after,dispatchFor:message}).status,'unobserved');
  const current=page.query({chat}).cursor;
  assert.equal(page.query({chat,after:current,dispatchFor:otherChat}).status,'unobserved');
  await page.read(batch([start()]));
  assert.equal(page.query({chat,after,dispatchFor:otherChat}).phase,'dispatched');
  await page.read(batch([dispatch,...records]));
  assert.equal(page.query({chat,after,dispatchFor:otherChat}).phase,'started');
  assert.equal(page.query({chat,after:current,dispatchFor:otherChat}).status,'unobserved');
  assert.equal(page.query({chat,after,id:message,inputFor:otherChat}).matched,true);
  assert.equal(page.query({chat,after,id:message,inputFor:message}).status,'unobserved');
  assert.equal(page.query({chat,after:page.query({chat}).cursor,id:message,inputFor:otherChat}).status,'unobserved');
});

function fixture() {
  const listeners = new Map();
  let copyClicks = 0;
  let sent, response, clipboardWrites = 0, fetchCalls = 0, source = raw;
  const location = new URL('https://arena.ai/agent/' + chat);
  const clipboard = {writeText: async () => { clipboardWrites++; }};
  class Row {
    id = 'chat-message-' + message;
    dataset = {chatMessageId:message};
    isConnected = true;
    getClientRects() { return [{}]; }
    checkVisibility() { return true; }
    querySelectorAll() {
      return [{
        closest: selector => selector === '[id^="chat-message-"]' ? this : null,
        matches: () => false,
        checkVisibility: () => true,
        click: () => { copyClicks++; return clipboard.writeText(source); },
      }];
    }
    dispatchEvent(event) { sent = JSON.parse(event.detail); }
  }
  const row = new Row();
  const doc = {
    querySelectorAll:()=>[row],
    addEventListener:(name,listener)=>listeners.set(name,listener),
    dispatchEvent:event=>{sent=JSON.parse(event.detail);},
  };
  const native = function() { fetchCalls++; return response; };
  const window = {fetch:native};
  vm.runInNewContext(script, {
    window, location, URL, Request, TextDecoder, queueMicrotask,
    HTMLElement:Row, navigator:{clipboard}, CSS:{escape:id=>id}, CustomEvent,
    document:doc,
    console,
  });
  function copy(text = raw, history = false, expected = history ? 'copy' : 'stream') {
    const clicks = copyClicks;
    sent = undefined;
    source = text;
    listeners.get(history ? 'arena-harness-check-history' : 'arena-harness-read-reply')({
      target:row, detail:message, type:history ? 'arena-harness-check-history' : 'arena-harness-read-reply',
    });
    const evidence = expected === 'conflict' || expected === 'incomplete'
      ? {status:expected} : {source:text,origin:expected};
    assert.deepEqual(sent,{nonce:message,...evidence});
    assert.equal(clipboardWrites,0);
    assert.equal(copyClicks-clicks, expected === 'copy' ? 1 : 0);
    return sent.origin ?? sent.status;
  }
  async function read(text, {url = endpoint, mime = 'text/event-stream; charset=utf-8',
    chunkSize = 4096, open = false, error = false, method = 'GET', requestBody, status = 200} = {}) {
    const bytes = new TextEncoder().encode(text);
    let controller;
    const body = new ReadableStream({
      start(stream) {
        controller = stream;
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          stream.enqueue(bytes.slice(offset,offset + chunkSize));
        }
        if (!open && !error) stream.close();
      },
    });
    const original = new Response(body,{status,headers:{'content-type':mime}});
    response = Promise.resolve(original);
    const called = fetchCalls;
    const actual = window.fetch(url,{method,body:requestBody});
    assert.equal(actual,response,'the page receives the original Promise');
    assert.equal(fetchCalls,called + 1,'no extra fetch');
    assert.equal(await actual,original,'the page receives the original Response');
    if (open || error) {
      const reader = original.body.getReader();
      assert.equal((await reader.read()).done,false);
      if (error) controller.error(new Error('network interrupted'));
      await nextTick();
      await nextTick();
      return () => { controller.close(); reader.releaseLock(); };
    }
    assert.equal(await original.text(),text);
    await nextTick();
    await nextTick();
  }
  function query(fields) {
    sent = undefined;
    listeners.get('arena-harness-query-stream')({target:doc,detail:JSON.stringify({nonce:message,...fields})});
    assert.equal(sent.nonce,message);
    assert.equal(copyClicks,0,'query never clicks Copy');
    const {nonce,...result} = sent;
    return result;
  }
  return {copy,read,location,query};
}

const echo = '01a20904-1503-7264-b526-dfefcb99e51a';
const stamp = 'Bridge delivery ' + 'a'.repeat(32);
const submitted = 'First line\n\nSecond line\n\n'+stamp;
function request(chatId = chat, id = echo, text = submitted) {
  return {kind:'message',payload:{chatId:'agent-runner:'+chatId,messageId:id,trigger:'submit-message',
    message:{id,role:'user',parts:[{type:'text',text}]}}};
}
function input(page, packet = request(), answer = {ok:true,seq:23}, status = 200) {
  return page.read(JSON.stringify(answer),{url:'/api/chat/'+chat+'/input',mime:'application/json',method:'POST',
    requestBody:JSON.stringify(packet),status});
}

test('a successful input POST proves the original user ID and exact stamped text once', async () => {
  const page = fixture(), {cursor} = page.query({chat});
  await input(page);
  await input(page);
  assert.deepEqual(page.query({chat,after:cursor,submission:stamp}),{id:echo,source:submitted,seq:23,origin:'send'});
  assert.equal(page.query({chat,after:page.query({chat}).cursor,submission:stamp}).source,undefined);
  assert.equal(page.query({chat:otherChat,after:cursor,submission:stamp}).source,undefined);
});

test('another chat, a failed POST, missing acceptance and conflicting IDs cannot confirm a submission', async () => {
  const page = fixture(), {cursor} = page.query({chat});
  await input(page,request(otherChat));
  assert.equal(page.query({chat,after:cursor,submission:stamp}).status,'unobserved');
  await input(page,request(),{ok:true,seq:23},429);
  assert.equal(page.query({chat,after:cursor,submission:stamp}).status,'rejected');
  await input(page,request(),{ok:true});
  assert.equal(page.query({chat,after:cursor,submission:stamp}).source,undefined);
  await input(page,request(chat,message));
  assert.equal(page.query({chat,after:cursor,submission:stamp}).status,'conflict');
});

test('an unreadable successful HTTP response leaves the DOM fallback available', async () => {
  const page = fixture(), {cursor} = page.query({chat});
  await page.read('{"ok":truncated', {url:'/api/chat/'+chat+'/input',mime:'application/json',method:'POST',
    requestBody:JSON.stringify(request())});
  assert.equal(page.query({chat,after:cursor,submission:stamp}).status,'unobserved');
});

const hashes = ['A'.repeat(43),'B'.repeat(43)];
const callId = 'tc_9PCLT3k1R_C6iaN7pv9ahD';
const pickedId = '01a20904-1506-7264-b526-dfefcb99e51a';
const candidates = hashes.map((hash,index)=>({hash,index}));

function gallery(tool, output = {status:'awaiting_user_response',candidates}) {
  return [event(9,'data-agent-dispatch',{data:{inputId:echo}}),start(),begin(11),delta(12,raw),end(13),
    event(14,'tool-input-available',{toolName:tool,toolCallId:callId,input:{}}),
    event(15,'tool-output-available',{toolCallId:callId,output}),
    event(16,'finish',{messageMetadata:{nodeId:message,pending:true}})];
}

function selection(tool, method, values = candidates) {
  const packet = request(chat,pickedId);
  packet.payload.message.parts = [{type:'data-tool-results',data:[{requestNodeId:message,tool,toolCallId:callId,
    output:{status:'completed',selection_method:method,selected_index:1,candidates:values}}]}];
  return packet;
}

test('choice continuation is observed only for a single fresh accepted target',async()=>{
  const page=fixture(), {cursor:after}=page.query({chat});
  const selected=selection('ask_user','user');
  const query={chat,after,choiceFor:message};
  await input(page,selected,{ok:false},409);
  assert.equal(page.query(query).status,'unobserved');
  const malformed=structuredClone(selected);
  malformed.payload.message.parts[0].data.push({toolCallId:'unexpected'});
  await input(page,malformed);
  assert.equal(page.query(query).status,'unobserved');
  await input(page,selected);
  assert.equal(page.query(query).inputId,pickedId);
  assert.equal(page.query({...query,choiceFor:otherChat}).status,'unobserved');
  assert.equal(page.query({...query,after:page.query({chat}).cursor}).status,'unobserved');
  const competing=structuredClone(selected);
  competing.payload.message.id=competing.payload.messageId=otherChat;
  await input(page,competing);
  assert.equal(page.query(query).status,'unobserved');
});

test('pending image and voice tools carry all ordered previews without any assistant HTML', async () => {
  for (const [tool,kind] of [['generate_image','image'],['add_voice','audio']]) {
    const page = fixture(), {cursor} = page.query({chat});
    await page.read(batch(gallery(tool)));
    const proof = page.query({chat,mediaFor:echo,after:cursor});
    assert.equal(proof.origin,'media');
    assert.equal(proof.id,message);
    assert.equal(proof.complete,false);
    assert.deepEqual(proof.cards,[{tool,kind,callId,hashes}]);
    assert.equal(page.query({chat,mediaFor:message,after:cursor}).origin,undefined);
  }
});

test('only an accepted choice for the exact card and previews confirms a Select or a Skip', async () => {
  for (const [tool,method] of [['generate_image','user'],['generate_image','skip'],['add_voice','user'],['add_voice','skip']]) {
    const page = fixture(), {cursor} = page.query({chat});
    await page.read(batch(gallery(tool)));
    await input(page,selection(tool,method,[...candidates].reverse()));
    assert.equal(page.query({chat,mediaFor:echo,after:cursor}).cards[0].answer,undefined);
    await input(page,selection(tool,method),{ok:false},429);
    assert.equal(page.query({chat,mediaFor:echo,after:cursor}).cards[0].answer,undefined);
    await input(page,selection(tool,method));
    await input(page,selection(tool,method));
    assert.deepEqual(page.query({chat,mediaFor:echo,after:cursor}).cards[0].answer,{method,index:1,inputId:pickedId});
  }
});

test('an interrupted replay or a trim before the assistant start cannot authorize a stale gallery', async () => {
  const page = fixture(), {cursor} = page.query({chat});
  const events = gallery('generate_image');
  await page.read(batch(events));
  await page.read(batch(events.slice(0,-1)));
  assert.equal(page.query({chat,mediaFor:echo,after:cursor}).status,'incomplete');
  await page.read(batch(events));
  assert.equal(page.query({chat,mediaFor:echo,after:cursor}).origin,'media');

  const trimmed = fixture(), before = trimmed.query({chat}).cursor;
  await trimmed.read(batch([events[0],{seq_num:10,headers:[['','trim']]},
    ...events.slice(1).map(record=>({...record,seq_num:record.seq_num+1}))]));
  assert.equal(trimmed.query({chat,mediaFor:echo,after:before}).origin,undefined);
});

test('a finished packet with a missing native asset cannot be published as a complete partial batch', async () => {
  const page = fixture(), {cursor} = page.query({chat});
  const first = gallery('generate_image',{status:'success',hash:hashes[0]}).slice(0,-1);
  await page.read(batch([...first,event(16,'tool-input-available',{toolName:'generate_image',toolCallId:'tc_missing'}),
    event(17,'tool-output-available',{toolCallId:'tc_missing',output:{status:'success'}}),finish(18)]));
  assert.equal(page.query({chat,mediaFor:echo,after:cursor}).origin,undefined);
});

test('the text following a media choice needs the exact accepted input ID, not only a newer UUID', async () => {
  const page = fixture(), {cursor} = page.query({chat});
  await page.read(batch([event(9,'data-agent-dispatch',{data:{inputId:otherChat}}),...records]));
  assert.equal(page.query({chat,after:cursor,echo,exactInput:true}).origin,undefined);
  assert.equal(page.query({chat,after:cursor,echo:otherChat,exactInput:true}).source,raw);
  const replay = fixture(), before = replay.query({chat}).cursor;
  await replay.read(batch([event(9,'data-agent-dispatch',{data:{inputId:echo}}),start()]));
  await replay.read(batch([event(9,'data-agent-dispatch',{data:{inputId:otherChat}}),...records]));
  assert.equal(replay.query({chat,after:before,echo,exactInput:true}).origin,undefined);
  assert.equal(replay.query({chat,after:before,echo:otherChat,exactInput:true}).origin,undefined);

  const unbound = fixture(), initial = unbound.query({chat}).cursor;
  await unbound.read(batch([event(9,'data-agent-dispatch',{data:{inputId:echo}}),start()]));
  await unbound.read(batch(records));
  assert.equal(unbound.query({chat,after:initial,echo,exactInput:true}).origin,undefined);
});

test('a fresh completed response can be selected with only a cursor and the echoed submission ID', async () => {
  const page = fixture(), {cursor} = page.query({chat});
  const close = await page.read(batch(records),{open:true});
  try {
    assert.deepEqual(page.query({chat,after:cursor,echo}),{id:message,source:raw,origin:'stream'});
    assert.equal(page.query({chat,id:message}).source,raw);
    assert.equal(page.query({chat:otherChat,after:cursor,echo}).source,undefined);
    assert.equal(page.query({chat,after:cursor,echo:message}).source,undefined);
  } finally { close(); }
});

test('excludes backfill, unfinished, rich, and ambiguous replies from detached selection', async () => {
  const newer = '01a20904-1505-7264-b526-dfefcb99e51a';
  const rich = [start(),event(11,'tool-input-available'),begin(12),delta(13,raw),end(14),finish(15)];
  const second = [event(15,'start',{messageId:newer}),begin(16),delta(17,raw),end(18),finish(19,newer)];
  for (const segments of [[records,records],[[],records.slice(0,-1)],[[],rich],[[],[...records,...second]]]) {
    const page = fixture();
    await page.read(batch(segments[0]));
    const {cursor} = page.query({chat});
    await page.read(batch(segments[1]));
    assert.equal(page.query({chat,after:cursor,echo}).source,undefined);
  }
});

test('compares a complete reply while fetch is still open, including split UTF-8 and CRLF', async () => {
  const page = fixture();
  const close = await page.read(batch(records,'\r\n'),{chunkSize:7,open:true});
  try {
    assert.equal(page.copy(),'stream');
    assert.equal(page.copy(raw.replace('probe.txt','changed.txt'),true),'copy');
  } finally { close(); }
});

test('assembles multiple parts in opening order and ignores exact repeated records', async () => {
  const page = fixture();
  const parts = [
    start(), begin(11,'first'), begin(12,'second'), delta(13,raw,'second'),
    delta(14,'Explanation\n\n','first'), end(15,'first'), end(16,'second'), finish(17),
  ];
  await page.read(batch(parts.slice(0,5)) + batch(parts.slice(2)));
  assert.equal(page.copy('Explanation\n\n' + raw),'stream');
});

test('a late start or a broken sequence never makes a complete reply', async () => {
  for (const events of [records.slice(1), records.filter(record=>record.seq_num!==12),
    [start(), begin(11), delta(12,raw), finish(13)],
    [start(), begin(11), delta(12,raw), end(13), finish(14,otherChat)],
    [start(), begin(11), {seq_num:12}, delta(13,raw), end(14), finish(15)],
    [start(), begin(11), {seq_num:12,body:'{}'}, delta(13,raw), end(14), finish(15)]]) {
    const page = fixture();
    await page.read(batch(events));
    assert.equal(page.copy(raw,false,events[0] === records[1] ? 'copy' : 'incomplete'),events[0] === records[1] ? 'copy' : 'incomplete');
  }
});

test('conflicting replay removes the affected observation', async () => {
  const page = fixture();
  await page.read(batch(records) + batch([delta(12,'a different record at the same sequence')]));
  assert.equal(page.copy(raw,false,'incomplete'),'incomplete');
});

test('a valid independent observation survives a reader with an inconsistent replay', async () => {
  const page = fixture();
  const bad = delta(12,'Invalidated text');
  await page.read(batch(records));
  await page.read(batch([start(),begin(11),bad,end(13),finish(14)]) + batch([records[2]]));
  assert.equal(page.copy(),'stream');
});

test('a later response on the same long-lived connection remains observable', async () => {
  const page = fixture();
  const envelope = 'event: ping\ndata: ' + JSON.stringify({heartbeat:' '.repeat(64 * 1024)}) + '\n\n';
  await page.read(envelope.repeat(18) + batch(records),{chunkSize:65536});
  assert.equal(page.copy(),'stream');
});

test('the cloned read-ahead is bounded and Copy still works after the limit', async () => {
  const page = fixture();
  const envelope = 'event: ping\ndata: ' + JSON.stringify({heartbeat:' '.repeat(64 * 1024)}) + '\n\n';
  await page.read(envelope.repeat(257) + batch(records),{chunkSize:65536});
  assert.equal(page.copy(raw,false,'copy'),'copy');
});

test('an interrupted stream is separate from reconnect, and a fresh full replay can match', async () => {
  const page = fixture();
  await page.read(batch(records.slice(0,3)),{error:true});
  assert.equal(page.copy(raw,false,'incomplete'),'incomplete');
  await page.read(batch(records.slice(3)));
  assert.equal(page.copy(raw,false,'incomplete'),'incomplete');
  await page.read(batch(records));
  assert.equal(page.copy(),'stream');
});

test('an incomplete replay of the same ID cannot revive an older completed response', async () => {
  const page = fixture();
  await page.read(batch(records));
  await page.read(batch([start(),begin(11),delta(12,'Unfinished new reply')]));
  assert.equal(page.copy(raw,false,'incomplete'),'incomplete');
  await page.read(batch(records));
  assert.equal(page.copy(),'stream');
});

test('a new source with the same native ID and different text reports a conflict even if Copy agrees', async () => {
  const page = fixture();
  await page.read(batch(records));
  const changed = raw + '\nAltered answer';
  await page.read(batch([start(),begin(11),delta(12,changed),end(13),finish(14)]));
  assert.equal(page.copy(changed,true),'copy');
  assert.equal(page.copy(changed,false,'conflict'),'conflict');
});

test('wrong route, method and media type stay unobserved', async () => {
  const page = fixture();
  await page.read(batch(records),{url:'/api/chat/' + otherChat + '/events'});
  await page.read(batch(records),{url:'https://example.test' + endpoint});
  await page.read(batch(records),{method:'POST'});
  await page.read(batch(records),{mime:'application/json'});
  await page.read(batch([start(otherChat),begin(11),delta(12,raw),end(13),finish(14,otherChat)]));
  assert.equal(page.copy(raw,false,'copy'),'copy');
  await page.read(batch(records));
  page.location.pathname = '/agent/' + otherChat;
  assert.equal(page.copy(raw,false,'copy'),'copy');
});
