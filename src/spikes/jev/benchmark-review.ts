// Local, network-free evidence review page. Raw seller text stays in ignored state/.
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { rules } from "./jev.ts";
import type { WatchInput } from "./jev.ts";
import type { Case, Label } from "./benchmark.ts";
const read = async (p: string) => JSON.parse(await readFile(p, "utf8"));
async function main() {
  const [dir = "state/jev-benchmark", split = "dev", variant = "literal"] =
    process.argv.slice(2);
  const data: { watchers: Record<string, WatchInput>; cases: Case[] } =
    await read(join(dir, split + ".json"));
  const names = await readdir(dir),
    evaluations = new Map();
  for (const name of names.filter(
    (n) => n.startsWith(`eval-${split}-${variant}-`) && n.endsWith(".json"),
  )) {
    const r = await read(join(dir, name));
    evaluations.set(r.key, r);
  }
  const reference: Record<string, Label> = await read(
    join(dir, `reference-${split}.json`),
  );
  const rows = data.cases.map((c) => ({
    key: c.key,
    watcher: data.watchers[c.watcherId].criteria.name,
    title: c.listing.title,
    description: c.listing.description,
    attributes: c.listing.attributes,
    price: c.listing.price,
    shipping: c.listing.shipping,
    rules: rules(data.watchers[c.watcherId]).map((r) => ({
      id: r.id,
      requirement: r.requirement,
      hard: r.hard,
      reference: reference[c.key + ":" + r.id],
      answer:
        evaluations.get(c.key)?.known?.[r.id] ??
        evaluations.get(c.key)?.answers?.[r.id],
    })),
  }));
  const payload = JSON.stringify(rows).replace(/</g, "\\u003c");
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Jev evidence review — ${split}</title><style>body{font:16px system-ui;max-width:1050px;margin:30px auto;padding:0 20px;color:#18232b;background:#f5f7f9}header{position:sticky;top:0;background:#f5f7f9;padding:12px 0}button,select,input{font:inherit;padding:8px;margin:4px}article{background:white;border:1px solid #ccd3db;border-radius:10px;margin:20px 0;padding:20px}.rule{border-top:1px solid #ddd;padding:14px 0}.error{border-left:4px solid #c34;padding-left:12px}.evidence{white-space:pre-wrap;background:#eef2f5;padding:12px}small{color:#52606b}input{width:75%}</style><header><h1>Jev evidence review: ${split}</h1><p>Model-assisted labels. Review the original evidence; neither model is ground truth. Changes stay in this page until downloaded. No network requests.</p><label><input id="only" type="checkbox" checked style="width:auto"> Show disagreements only</label><button id="download">Download corrections</button><span id="count"></span></header><main id="cases"></main><script>
const rows=${payload}, corrections={};
const el=(tag,text)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e};
function render(){const root=document.getElementById('cases');root.replaceChildren();const only=document.getElementById('only').checked;for(const c of rows){const rules=c.rules.filter(r=>!only||r.answer?.choice!==r.reference?.label);if(!rules.length)continue;const a=el('article');a.append(el('h2',c.watcher+' · '+c.title),el('small',c.key));const details=el('details');details.append(el('summary','Original listing evidence'));const evidence=el('div',c.description+'\\n\\n'+c.attributes.join('\\n')+'\\nPrice: '+c.price+' · '+c.shipping);evidence.className='evidence';details.append(evidence);details.open=true;a.append(details);for(const r of rules){const key=c.key+':'+r.id,d=el('div');d.className='rule'+(r.answer?.choice!==r.reference?.label?' error':'');d.append(el('strong',(r.hard?'Mandatory: ':'')+r.requirement));d.append(el('p','Reference: '+r.reference?.label+' · Jev: '+(r.answer?.choice??'no answer')+' · Probabilities: '+JSON.stringify(r.answer?.probabilities)));d.append(el('small',(r.reference?.evidence??'')+' — '+(r.reference?.reason??'')));const controls=el('div'),select=el('select');for(const label of ['','supported','contradicted','missing']){const o=el('option',label||'Keep reference label');o.value=label;select.append(o)}select.value=corrections[key]?.label??'';select.setAttribute('aria-label','Corrected evidence label');const note=el('input');note.placeholder='Evidence and reason for correction';note.value=corrections[key]?.reason??'';note.setAttribute('aria-label','Correction evidence and reason');const update=()=>{if(select.value)corrections[key]={ruleId:r.id,label:select.value,evidence:note.value,reason:note.value};else delete corrections[key];document.getElementById('count').textContent=Object.keys(corrections).length+' corrections'};select.onchange=update;note.oninput=update;controls.append(select,note);d.append(controls);a.append(d)}root.append(a)}}
document.getElementById('only').onchange=render;document.getElementById('download').onclick=()=>{if(Object.values(corrections).some(c=>!c.reason.trim())){alert('Please add evidence/reason for each correction.');return}const url=URL.createObjectURL(new Blob([JSON.stringify(corrections,null,2)],{type:'application/json'}));const a=el('a');a.href=url;a.download='reference-overrides-${split}.json';a.click();URL.revokeObjectURL(url)};render();
</script></html>`;
  await writeFile(join(dir, `review-${split}.html`), html, { mode: 0o600 });
  console.log(join(dir, `review-${split}.html`));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
