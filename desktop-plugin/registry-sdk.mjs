import ts from 'typescript'

export function currentSection(sections, name) {
  return sections?.find(section => section.name===name && !section.retire && !section.complete && section.text?.trim())
}

// The PTC registry pins its program bindings in ToolStep and publishes their
// native TypeScript declarations. The root registry exposes only run_code.
export function programBindings(sections, toolStep) {
  if (!toolStep?.declarations.some(tool=>tool.name==='run_code') || !currentSection(sections,'tools:ptc-only')) return
  const sdk = currentSection(sections,'tools:sdk')?.text
  const fence = sdk?.lastIndexOf('\n```ts\n') ?? -1
  if (fence<0 || !sdk.trimEnd().endsWith('\n```')) return
  const source = ts.createSourceFile('harness-sdk.ts',sdk.trimEnd().slice(fence+7,-4),ts.ScriptTarget.Latest)
  if (source.parseDiagnostics.length) return
  const interfaces = key => source.statements.filter(node=>ts.isInterfaceDeclaration(node) && node.name.text===key)
  const args = interfaces('ToolArgsMap')
  const outputs = interfaces('ToolOutputMap')
  if (args.length!==1 || outputs.length!==1) return
  const members = node => new Map(node.members.filter(member=>ts.isPropertySignature(member) && member.type &&
    (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))).map(member=>[member.name.text,member]))
  const inputTypes = members(args[0])
  const outputTypes = members(outputs[0])
  if (inputTypes.size!==args[0].members.length || outputTypes.size!==outputs[0].members.length ||
      inputTypes.size!==outputTypes.size || [...inputTypes.keys()].some(name=>!outputTypes.has(name))) return
  return new Map([...inputTypes].map(([name,input])=>[name,{
    input: input.type.getText(source),
    output: outputTypes.get(name).type.getText(source),
    description: source.text.slice(input.getFullStart(),input.getStart(source)).trim(),
  }]))
}

export async function liveProgramBindings(ctx, agent, signal) {
  signal?.throwIfAborted()
  const {ToolStep} = await import('@deepseek-ai/dsh-tools/pipeline')
  const toolStep = ToolStep.capture(ctx.tools,agent)
  const modelSelection = agent.model.current()
  // Do not associate the inspection with a provider request's turn signal.
  const assembly = await ctx.systemPrompt.assemble({agent,scope:agent,modelSelection,toolStep})
  signal?.throwIfAborted()
  return programBindings(assembly.sections,toolStep)
}

export function sameBinding(first, second) {
  return !!first && !!second && first.input===second.input && first.output===second.output &&
    first.description===second.description
}
