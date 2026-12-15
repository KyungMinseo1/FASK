// fask-viz benchmark: real-screen inspection in Electron. Seeds one question per generated answer,
// opens each, checks that data is visible, and operates every control while watching for errors.
// Input FASK_RENDER_IN ([{ id, answer }]); output FASK_RENDER_OUT. Launched by tests/viz-eval/eval.ts.
const { app, BrowserWindow } = require('electron')
const { mkdtempSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { PersonalStore } = require('./.smoke/store.cjs')
const { registerPersonal } = require('./.smoke/personal.cjs')

const input = JSON.parse(readFileSync(process.env.FASK_RENDER_IN, 'utf8'))
const outputPath = process.env.FASK_RENDER_OUT
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const consoleErrors = []

// Page helpers: setValue for React inputs, visibility of drawn data, and control operations.
const HELPERS = `(()=>{if(window.__viz)return;
const setValue=(el,v)=>{const proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}))};
const frame=()=>new Promise((r)=>requestAnimationFrame(()=>r()));
// A horizontal or vertical line has a zero-area box, so a touching edge counts as overlap.
const overlaps=(a,b)=>a.width+a.height>0&&Math.min(a.right,b.right)>=Math.max(a.left,b.left)&&Math.min(a.bottom,b.bottom)>=Math.max(a.top,b.top);
// The view's own drawing, not an SVG that KaTeX draws inside a formula (e.g. a square root).
const plotSvg=(v)=>[...v.querySelectorAll('svg')].find((s)=>!s.closest('.katex'));
const root=()=>document.querySelector('.question-detail .viz');
window.__viz={
  setValue,
  visibleOk(){const r=root();if(!r)return false;return [...r.querySelectorAll('.viz-view')].every((v)=>{const svg=plotSvg(v);if(svg){const box=svg.getBoundingClientRect();return [...v.querySelectorAll('.viz-data')].some((d)=>overlaps(d.getBoundingClientRect(),box))}return v.innerText.trim().length>0})},
  viewErrors(){return document.querySelectorAll('.question-detail .viz-view-error').length},
  controls(){const r=root();return r?[...r.querySelectorAll('[data-control-type]')].map((c)=>c.dataset.controlType):[]},
  async operate(index,measure){
    const c=root().querySelectorAll('[data-control-type]')[index];const type=c.dataset.controlType;const label=c.querySelector('.viz-control-label')?.textContent??type;
    const steps=[];const check=(desc)=>steps.push({desc,visible:window.__viz.visibleOk(),viewErrors:window.__viz.viewErrors()});
    let frames=null;
    if(type==='slider'){const el=c.querySelector('input[type=range]');const min=Number(el.min),max=Number(el.max),orig=el.value;const n=measure?30:10;const gaps=[];let last=performance.now();
      for(let i=0;i<=n;i++){const v=String(min+((max-min)*i)/n);setValue(el,v);await frame();const now=performance.now();gaps.push(now-last);last=now;check(label+'='+el.value)}
      if(measure){gaps.sort((a,b)=>a-b);frames=gaps[Math.min(gaps.length-1,Math.floor(gaps.length*0.95))]}
      setValue(el,orig);await frame()}
    else if(type==='toggle'){const el=c.querySelector('input');for(let i=0;i<2;i++){el.click();await frame();check(label+'='+el.checked)}}
    else if(type==='choice'){const buttons=[...c.querySelectorAll('button')];const active=buttons.find((b)=>b.classList.contains('active'))??buttons[0];for(const b of buttons){b.click();await frame();check(label+'='+b.textContent)}active.click();await frame()}
    else if(type==='steps'){const next=[...c.querySelectorAll('button')].find((b)=>b.textContent==='다음');const prev=[...c.querySelectorAll('button')].find((b)=>b.textContent==='이전');for(let i=0;i<60&&!next.disabled;i++){next.click();await frame();check(label+' '+(c.querySelector('.viz-steps-count')?.textContent??''))}prev.click();await frame();check(label+' 이전')}
    else if(type==='timer'){const play=()=>[...c.querySelectorAll('button')].find((b)=>b.textContent==='재생'||b.textContent==='멈춤');play().click();await new Promise((r)=>setTimeout(r,1000));check(label+' 재생');play().click();await frame();check(label+' 멈춤')}
    return {type,steps,frames}
  }
}})()`

app.setPath('userData', mkdtempSync(join(tmpdir(), 'fask-viz-render-')))
app.whenReady().then(async () => {
  const result = { items: {}, heapStart: null, heapEnd: null }
  try {
    const dataDir = mkdtempSync(join(tmpdir(), 'fask-viz-render-db-'))
    const seed = new PersonalStore(dataDir)
    const project = seed.list('project')[0]
    seed.saveSettings({ ...seed.settings(), organize: false, autoTitle: false, answerHabits: false, memoryScope: 'off' })
    const now = Date.now()
    input.forEach(({ id, answer }, i) => {
      const createdAt = new Date(now - i * 1000).toISOString()
      seed.put('question', seed.active, {
        id: `eval-${i}`,
        projectId: project.id,
        createdAt,
        title: `평가 ${id}`,
        turns: [
          {
            id: `eval-turn-${i}`,
            createdAt,
            raw: '평가',
            refined: '',
            sent: '평가',
            answer,
            model: 'eval',
            actualModel: 'eval',
            status: 'completed',
            complexity: 'simple',
            routingReason: '평가',
            attachment: null,
            documents: [],
            error: '',
            revision: 1
          }
        ],
        conceptIds: [],
        suggestions: [],
        memo: '',
        important: false
      })
    })
    seed.close()

    const win = new BrowserWindow({
      width: 1380,
      height: 940,
      show: false,
      webPreferences: {
        preload: join(__dirname, '../out/preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        backgroundThrottling: false
      }
    })
    win.webContents.on('console-message', (_e, level, message) => level === 3 && consoleErrors.push(message))
    registerPersonal(dataDir, () => win)
    const js = async (source) => {
      await win.webContents.executeJavaScript(HELPERS)
      return win.webContents.executeJavaScript(source)
    }
    const until = async (fn, ms) => {
      const end = Date.now() + ms
      while (Date.now() < end) {
        if (await fn()) return true
        await pause(50)
      }
      return false
    }
    await win.loadFile(join(__dirname, '../out/renderer/index.html'))
    win.showInactive()
    await until(() => js("!!document.querySelector('.search-field input')"), 10000)
    result.heapStart = await js('performance.memory.usedJSHeapSize')

    for (const { id } of input) {
      const title = `평가 ${id}`
      const errorsBefore = consoleErrors.length
      const item = {
        renderOk: false,
        renderMs: null,
        viewErrors: 0,
        consoleErrors: 0,
        invisibleAt: [],
        controlsTested: {},
        frameP95: null
      }
      result.items[id] = item
      await js(`__viz.setValue(document.querySelector('.search-field input'),${JSON.stringify(title)})`)
      const found = await until(
        () =>
          js(
            `(()=>{const c=[...document.querySelectorAll('.question-card')];return c.length===1&&c[0].textContent.includes(${JSON.stringify(title)})})()`
          ),
        5000
      )
      if (!found) continue
      // Timed from the card click until this question's block (not the previous note's) has rendered.
      item.renderMs = await js(
        `new Promise((done)=>{const t0=performance.now();document.querySelector('.question-card').click();const end=t0+3000;const tick=()=>{if(document.querySelector('.question-detail h2')?.textContent===${JSON.stringify(title)}&&document.querySelector('.question-detail .viz:not(.viz-pending)'))done(performance.now()-t0);else if(performance.now()>end)done(null);else requestAnimationFrame(tick)};tick()})`
      )
      if (item.renderMs === null) continue
      if (await js("!!document.querySelector('.question-detail .viz-predict')"))
        await js("document.querySelector('.question-detail .viz-predict-options button').click()")
      await pause(50)
      let visible = await js('__viz.visibleOk()')
      if (!visible) item.invisibleAt.push('기본')
      item.viewErrors = await js('__viz.viewErrors()')
      const controls = await js('__viz.controls()')
      let measured = false
      for (let i = 0; i < controls.length; i++) {
        const measure = controls[i] === 'slider' && !measured
        const op = await js(`__viz.operate(${i},${measure})`)
        if (measure) {
          measured = true
          item.frameP95 = op.frames
        }
        item.controlsTested[op.type] = (item.controlsTested[op.type] ?? 0) + 1
        for (const s of op.steps) {
          if (!s.visible) item.invisibleAt.push(s.desc)
          item.viewErrors = Math.max(item.viewErrors, s.viewErrors)
        }
      }
      visible = await js('__viz.visibleOk()')
      if (!visible) item.invisibleAt.push('조작 후')
      item.consoleErrors = consoleErrors.length - errorsBefore
      item.renderOk =
        (await js("document.querySelectorAll('.question-detail .viz-error').length===0")) &&
        item.viewErrors === 0 &&
        item.consoleErrors === 0 &&
        item.invisibleAt.length === 0
    }
    result.heapEnd = await js('performance.memory.usedJSHeapSize')
  } catch (error) {
    result.error = String(error?.stack ?? error)
  } finally {
    writeFileSync(outputPath, JSON.stringify(result, null, 2))
    app.exit(result.error ? 1 : 0)
  }
})
