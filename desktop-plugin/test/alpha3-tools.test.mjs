import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const prefix = process.env.ARENA_DSH_ALPHA3_PREFIX
const arena = {provider:'arena', model:'agent-mode'}
const other = {provider:'test', model:'other'}
const tool = (name, description) => ({name,description,parameters:{type:'object',properties:{path:{type:'string'}},required:['path']},
  output:{schema:{type:'integer'},render:()=>[]},execute:()=>42})

for (const mode of ['native','ptc']) {
  test('alpha.3 exposes the current '+mode+' tool reference only to Arena', {skip:!prefix}, async t => {
    const require = createRequire(join(resolve(prefix),'package.json'))
    const upstream = name => import(pathToFileURL(require.resolve('@deepseek-ai/'+name)))
    const { Context } = await upstream('cordis')
    const { default: Tools } = await upstream('dsh-tools')
    const { NativeToolRegistry, ToolStep } = await upstream('dsh-tools/pipeline')
    const { Session } = await upstream('dsh-session')
    const { createScope } = await upstream('dsh-scope')
    const { registerToolHelp } = await import(pathToFileURL(join(resolve(prefix),'node_modules/dsh-arena-desktop/tool-help.mjs')))
    const ctx = new Context()
    t.after(()=>ctx.fiber.dispose())
    await ctx.plugin((await upstream('dsh-session-projection')).default)
    await ctx.plugin((await upstream('dsh-system-prompt')).default)
    await ctx.plugin(Tools)
    ctx.provide('ptcRuntime',{language:'typescript',programFormat:'function-body'})
    const registry = mode==='native' ? new NativeToolRegistry() : new (await upstream('dsh-tool-registry-ptc')).PtcToolRegistry(ctx,{name:'run_code'})
    if (mode==='native') ctx.tools.setRoot(registry)
    else registry.mountRoot()
    await ctx.plugin({name:'arena-help-fixture',inject:['tools','systemPrompt'],apply:registerToolHelp})
    const removeTool = ctx.tools.register(tool('example.reader','Read a local example'))
    ctx.tools.register(tool('withheld','UNRELATED PRIVATE TOOL'))
    ctx.systemPrompt.section({name:'tool:withheld',order:4,text:'UNRELATED PRIVATE GUIDE'})
    let selection = arena
    const agent = {ctx,session:Session.create('arena-alpha3-fixture'),model:{current:()=>selection}}
    await ctx.plugin({name:'withhold-fixture-tool',inject:['tools'],apply(inner) {
      createScope(inner,agent).ctx.tools.restrict({deny:['withheld']})
    }})
    const signal = new AbortController().signal
    const prepare = () => {
      const toolStep = ToolStep.capture(ctx.tools,agent)
      return ctx.systemPrompt.assemble({scope:agent,agent,modelSelection:selection,toolStep,signal}).then(assembly=>({toolStep,assembly}))
    }
    const {toolStep,assembly} = await prepare()
    const names = mode==='native' ? toolStep.declarations : registry.bindings(agent,toolStep)
    const help = names.find(definition=>definition.name==='arena_tool_help')
    assert.ok(help)
    assert.ok(assembly.sections.some(section=>section.name==='arena:tool-help' && section.text))
    const exec = {toolStep,agent,signal,definition:help,...mode==='ptc' && {parent:Symbol('program')}}
    assert.match((await help.execute({},exec)).text,/example\.reader/)
    const reply = await help.execute({name:'example.reader'},exec)
    assert.match(reply.text,/path/)
    assert.match(reply.text,/Read a local example/)
    assert.match(reply.text,mode==='native' ? /canonicalOutput/ : /Inside run_code/)
    assert.doesNotMatch((await help.execute({guide:'tool:withheld'},exec)).text,/UNRELATED/)
    removeTool()
    ctx.tools.register(tool('example.reader','Replacement callable next step'))
    assert.doesNotMatch((await help.execute({name:'example.reader'},exec)).text,/Read a local example|Replacement/)
    selection = other
    const changed = await prepare()
    const available = mode==='native' ? changed.toolStep.declarations : registry.bindings(agent,changed.toolStep)
    assert.ok(!available.some(definition=>definition.name==='arena_tool_help'))
    assert.ok(!changed.assembly.sections.some(section=>section.name==='arena:tool-help' && section.text))
    await assert.rejects(help.execute({},exec),/admitted Arena step/)
  })
}
