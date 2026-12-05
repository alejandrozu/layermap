import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

// Execute the shipping serializer and importer. Geometry/network and DOM controls
// are isolated so failures and a genuinely fresh map can be tested offline.
const html = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
const between = (start, end) => {
  const i = html.indexOf(start), j = html.indexOf(end, i);
  assert.ok(i >= 0 && j > i, `Cannot locate ${start}`);
  return html.slice(i, j);
};
const serializer = between('function project() {', '\nlet saveT;');
const importer = between('async function applyProject(', "\n$('#saveProj').onclick");
const fileHandler = between("$('#openProj').onclick", '\nasync function resetMap()');
const defaults = html.match(/^let S = (.*);\r?$/m)[1];
const plain = value => JSON.parse(JSON.stringify(value));

function harness(options = {}) {
  const host = { options, calls: [], ui: {}, undo: 0, toasts: [] };
  const context = vm.createContext({ host, console, clearTimeout });
  vm.runInContext(`
    const state = { cracked:new Set(), deleted:new Set(), colors:new Map(), combos:new Map(), renames:new Map() };
    let S = ${defaults};
    let legend = {title:'Previous legend', labels:{}, order:[], pos:[0.02,0.62]};
    let palette = ['#123456'], active = '#123456', comboSeq = 1, curMap = null;
    let mode = 'crack', choroRun = 0, choroT = 0, choroUndoArmed = true;
    const tools = {crack:'crack',delete:'tap',color:'tap'};
    const view = {lon:10,lat:15,s:3};
    const nodes = new Map();
    function node(id,kind,parent,lvl=0) { const n={id,kind,parent,lvl,name:id,kids:null}; nodes.set(id,n); if(parent) (parent.kids||(parent.kids=[])).push(n); return n; }
    const earth=node('W','earth',null), region=node('R:NAM','region',earth), country=node('USA','country',region);
    const INDEX={c:{USA:{L:[['Division'],['State']],N:[1,3]}}};
    async function ensureLevels(cid,L,hints) {
      host.calls.push({cid,L,hints:hints&&[...hints]});
      if(host.options.loadError) throw new Error('Geometry unavailable');
      if(!nodes.has('USA:1:0')) node('USA:1:0','sub',country,1);
      if(L>=2 && (!host.options.partitioned || !hints || hints.includes('USA:1:0'))) {
        for(let i=0;i<3;i++) if(i!==host.options.skipIndex && !nodes.has('USA:2:'+i)) node('USA:2:'+i,'sub',nodes.get('USA:1:0'),2);
      }
    }
    const elements=new Map();
    function $(selector) { if(!elements.has(selector)) elements.set(selector,{}); return elements.get(selector); }
    function applyRenames(){} function closeRename(){} function bindStyle(){}
    function fixLegStats(){ if(!Array.isArray(S.legStats)) S.legStats=[]; }
    function setActive(color){active=color;}
    function updateTools(){host.ui.brush=!!S.brush&&((mode==='crack'&&tools.crack==='combine')||mode==='delete'||mode==='color');host.ui.brushRadius=S.brushR;}
    function setMode(value){mode=value;updateTools();}
    function clampView(){} function recompute(){} function requestRender(){}
    function syncLayersUI(){host.ui.satellite=S.satOn;host.ui.satelliteOpacity=S.satOp;}
    function syncPopUI(){host.ui.legend=legend.title;host.ui.choropleth=legend.choro&&legend.choro.metric;$('#popView').checked=!!S.choroView;}
    function pushUndo(){host.undo++;} function renderSaved(){} function scheduleSave(){}
    function toast(message){host.toasts.push(message);}
    ${serializer}
    ${importer}
    ${fileHandler}
    globalThis.api={project,applyProject,elements,setCurrentMap(value){curMap=value;},setEditor(value, settings){mode=value;Object.assign(tools,settings);}};
  `, context);
  return { api: context.api, host };
}

function modifiedMap() {
  return {
    app:'layermap',v:1,
    cracked:['W','R:NAM','USA','USA:1:0'],
    deleted:['USA:2:2'],
    colors:{'X:7':'#ab1234','USA:2:2':'#34ab12'},
    combos:[['X:7',{n:'Custom combined region',m:['USA:2:0','USA:2:1'],auto:0}]],
    renames:{'USA:2:2':'Custom name'},
    style:{ocean:'#102030',land:'#908070',border:'#abcdef',borderW:1.7,bmode:'color',regionW:3.4,satOn:true,satOp:45,satSea:false,elevOn:true,elevOp:30,urbOn:true,urbOp:60,names:true,legend:true,popOn:true,popLabels:true,popMetric:'dens',choroMetric:'dens',popK:8,popScheme:'census',brush:true,brushR:29,units:'imperial',comboNames:'pop',legStats:['pop','dens','area','count']},
    legend:{title:'Restoration test',labels:{'#ab1234':'A custom legend entry'},order:['#ab1234'],pos:[0.72,0.18],choro:{cols:['#ab1234'],metric:'dens',k:8,got:1,view:false,units:'imperial'}},
    palette:['#ab1234','#34ab12','#987654'],active:'#987654',
    editor:{mode:'color',tools:{crack:'combine',delete:'except',color:'tap'}},
    view:{lon:-95.5,lat:38.2,s:18.5}
  };
}

test('a modified map survives JSON export and import into a fresh map, including every serialized field', async () => {
  const first=harness();
  await first.api.applyProject(modifiedMap());
  const saved=JSON.stringify(first.api.project());
  const fresh=harness();
  await fresh.api.applyProject(JSON.parse(saved),{undo:true});
  assert.deepEqual(plain(fresh.api.project()),JSON.parse(saved));
  assert.equal(fresh.host.undo,1);
  assert.deepEqual(fresh.host.ui,{brush:true,brushRadius:29,satellite:true,satelliteOpacity:45,legend:'Restoration test',choropleth:'dens'});
});

test('imports geometry referenced only by hidden colours, deleted areas or names, including partition fallback', async () => {
  const {api,host}=harness({partitioned:true});
  const map={app:'layermap',v:1,cracked:['W','R:NAM'],deleted:['USA:2:0'],colors:{'USA:2:1':'#ff0000'},renames:{'USA:2:2':'Hidden saved name'}};
  await api.applyProject(map);
  const result=plain(api.project());
  assert.deepEqual(result.colors,map.colors);
  assert.deepEqual(result.deleted,map.deleted);
  assert.deepEqual(result.renames,map.renames);
  assert.equal(host.calls.length,2);
  assert.equal(host.calls[0].L,2);
  assert.equal(host.calls[1].hints,undefined);
});

test('unavailable geometry aborts before changing the current map or recording an undo step', async () => {
  const {api,host}=harness({loadError:true});
  const before=plain(api.project());
  await assert.rejects(api.applyProject(modifiedMap(),{undo:true}),/Geometry unavailable/);
  assert.deepEqual(plain(api.project()),before);
  assert.equal(host.undo,0);
});

test('a missing referenced region is rejected rather than silently dropping its colour', async () => {
  const {api,host}=harness({skipIndex:1});
  const before=plain(api.project());
  await assert.rejects(api.applyProject(modifiedMap(),{undo:true}),/Could not restore saved region: USA:2:1/);
  assert.deepEqual(plain(api.project()),before);
  assert.equal(host.undo,0);
});

test('invalid saved settings are rejected without changing the current map', async () => {
  for(const change of [{palette:'not an array'},{view:{lon:0,lat:0,s:-1}},{legend:{pos:[0.2]}},{v:99}]) {
    const {api,host}=harness();
    const before=plain(api.project());
    await assert.rejects(api.applyProject({...modifiedMap(),...change},{undo:true}));
    assert.deepEqual(plain(api.project()),before);
    assert.equal(host.undo,0);
  }
});

test('legacy Crackmap v1 files remain compatible', async () => {
  const {api}=harness();
  const legacy=modifiedMap();legacy.app='crackmap';
  await api.applyProject(legacy);
  const saved=plain(api.project());
  assert.equal(saved.app,'layermap');
  assert.deepEqual(saved.colors,legacy.colors);
  assert.deepEqual(saved.combos,legacy.combos);
  assert.deepEqual(saved.renames,legacy.renames);
});

test('view-only coloring scope survives export and old files recover it from their legend', async () => {
  const {api}=harness();
  const map=modifiedMap();map.style.choroView=true;map.legend.choro.view=true;
  await api.applyProject(map);
  assert.equal(api.elements.get('#popView').checked,true);
  const saved=JSON.parse(JSON.stringify(api.project()));
  const fresh=harness();
  await fresh.api.applyProject(saved);
  assert.equal(fresh.api.elements.get('#popView').checked,true);
  delete saved.style.choroView;
  const legacy=harness();
  await legacy.api.applyProject(saved);
  assert.equal(legacy.api.elements.get('#popView').checked,true);
  saved.style.choroView=false;
  await legacy.api.applyProject(saved);
  assert.equal(legacy.api.elements.get('#popView').checked,false);
});

test('new files restore the editing mode and active brush; legacy files preserve the current editor', async () => {
  const {api,host}=harness();
  await api.applyProject(modifiedMap());
  assert.equal(host.ui.brush,true);
  assert.equal(plain(api.project()).editor.mode,'color');
  const legacy=modifiedMap();delete legacy.editor;
  api.setEditor('delete',{delete:'tap'});
  await api.applyProject(legacy);
  assert.equal(plain(api.project()).editor.mode,'delete');
  assert.equal(host.ui.brush,true);
  api.setEditor('crack',{crack:'crack'});
  await api.applyProject(legacy);
  assert.equal(host.ui.brush,false);
});

test('the file-open handler reports a failed import without clearing the current map or claiming success', async () => {
  const {api,host}=harness({loadError:true});
  api.setCurrentMap({id:'existing',t:'Existing saved map'});
  const before=plain(api.project());
  const input={files:[{name:'modified.json',text:async()=>JSON.stringify(modifiedMap())}],value:'modified.json'};
  await api.elements.get('#fileIn').onchange({target:input});
  assert.deepEqual(plain(api.project()),before);
  assert.equal(host.undo,0);
  assert.deepEqual(host.toasts,['Could not open that file: Geometry unavailable']);
  assert.equal(input.value,'');
});

test('the file-open handler records one undo step and clears the previous cloud-map identity on success', async () => {
  const {api,host}=harness();
  api.setCurrentMap({id:'existing',t:'Existing saved map'});
  const input={files:[{name:'modified.json',text:async()=>JSON.stringify(modifiedMap())}],value:'modified.json'};
  await api.elements.get('#fileIn').onchange({target:input});
  assert.equal(host.undo,1);
  assert.deepEqual(host.toasts,['Opened modified.json']);
  assert.equal(plain(api.project()).fromMap,undefined);
  assert.equal(input.value,'');
});
