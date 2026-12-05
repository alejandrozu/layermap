import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import test from 'node:test';

const require=createRequire(import.meta.url);
const GDP=require('../site/gdp-model.js');
const html=readFileSync(new URL('../site/index.html',import.meta.url),'utf8');
function between(start,end){const i=html.indexOf(start),j=html.indexOf(end,i);assert.ok(i>=0&&j>i);return html.slice(i,j);}
const gdp=between('const GDP_CONFIG =','\nfunction populationLine(');
const apply=between('async function applyChoropleth(','\n// is the map currently coloured');
const recompute=between('function recompute(','\nlet topoSeq');
const serializer=between('function project() {','\nlet saveT;');
const importer=between('async function applyProject(',"\n$('#saveProj').onclick");
const defaults=html.match(/^let S = (.*);\r?$/m)[1];
const plain=value=>JSON.parse(JSON.stringify(value));
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
function dataset(values,unit='A units',year=2024){
  return {year,unit,source:{name:'Fixture provider',url:'https://example.org/data',method:'Fixture estimates'},values:Object.fromEntries(Object.entries(values).map(([id,value])=>[id,{value,year,method:'test observation'}]))};
}

function harness(fetch=()=>Promise.reject(new Error('Unexpected fetch'))){
  const host={fetch,populationLoads:0,undo:0,ui:{},toasts:[]};
  const context=vm.createContext({host,console:{error(){}},LayerMapGDP:GDP,clearTimeout});
  vm.runInContext(`
    let S=${defaults};S.choroMetric='gdp';
    const elements=new Map();function $(id){if(!elements.has(id))elements.set(id,{checked:false,textContent:'',appendChild(){}});return elements.get(id);}
    const document={activeElement:null,createElement(){return {};}};
    const nodes=new Map(),root={id:'W',kind:'earth',kids:[],parent:null};nodes.set('W',root);
    function node(id,kind='country',parent=root){const n={id,kind,name:id,parent,kids:null,bbox:[-5,-5,5,5]};nodes.set(id,n);(parent.kids||(parent.kids=[])).push(n);return n;}
    node('USA');node('BBB');
    const state={cracked:new Set(['W']),deleted:new Set(),colors:new Map(),combos:new Map(),renames:new Map()};
    let mode='crack',palette=['red','blue'],active='red',curMap=null,comboSeq=1,choroT=0,choroUndoArmed=true;
    const tools={crack:'crack',delete:'tap',color:'tap'},INDEX={c:{}};
    let display=[],outlines=[];const sel=new Set(),comboNodes=new Map();
    let legend={title:'Original legend',labels:{},order:[],pos:[0,0]};
    const view={lon:0,lat:0,s:1},W=100,H=100;let POP=null,choroRun=0;
    function updateCombineUI(){} function syncLegend(){host.ui.legendTitle=legend.title;} function scheduleSave(){} function requestRender(){}
    function syncPopUI(){if(S.choroMetric==='gdp'||(S.popLabels&&S.popMetric==='gdp'))loadGDP();} function pushUndo(){host.undo++;} function toast(message){host.toasts.push(message);}
    function applyRenames(){} function closeRename(){} function bindStyle(){} function updateTools(){} function clampView(){} function syncLayersUI(){}
    function fixLegStats(){if(!Array.isArray(S.legStats))S.legStats=[];} function setActive(color){active=color;} function setMode(value){mode=value;}
    async function ensureLevels(){throw new Error('Unexpected geometry request');}
    function comboNode(id){const r=state.combos.get(id);return {id,kind:'combo',name:r.n,members:r.m.map(id=>nodes.get(id))};}
    function autoComboName(r){return r.n;} function displayedUnder(){return [];}
    async function loadPop(){host.populationLoads++;throw new Error('Population unavailable');} async function popReady(){throw new Error('Population unavailable');} function popOf(){throw new Error('Population unavailable');}
    function popBreaks(values){return [(values[0]+values[values.length-1])/2];} function ramp(stops,k){return k===1?['red']:['red','blue'];}
    const SCHEMES={census:[]};function fmtBreak(value){return String(value);} function aUnit(){return 'km2';}
    function fetchJSON(file){return host.fetch(file);}
    function ensurePath(n){return n;}
    function choroActive(){return !!legend.choro&&display.some(n=>legend.choro.cols.includes(state.colors.get(n.id)));}
    ${gdp}
    ${recompute}
    ${apply}
    ${serializer}
    ${importer}
    recompute();
    globalThis.api={S,state,nodes,root,node,elements,cache:GDP_CACHE,applyChoropleth,loadGDP,syncGDPUI,syncGDPTopology,recompute,project,applyProject,
      current(){return {legend,colors:Object.fromEntries(state.colors),display:display.map(n=>n.id)};},
      setLegend(value){legend=value;},changeGDPSource};
  `,context);
  return {api:context.api,host};
}

test('changing the GDP source during an asynchronous colouring run cannot mix values and legend provenance',async()=>{
  const {api,host}=harness();
  api.cache.set('global2024',dataset({USA:100,BBB:200},'A units',2024));
  api.cache.set('oecd',dataset({USA:1000,BBB:2000},'B units',2023));
  const before=plain(api.current());
  const pending=api.applyChoropleth();
  api.S.gdpDataset='oecd';
  assert.equal(await pending,undefined);
  assert.deepEqual(plain(api.current()),before);
  assert.equal(host.undo,0);
  await api.applyChoropleth();
  const result=plain(api.current());
  assert.match(result.legend.title,/2023 \(B units\)/);
  assert.equal(result.legend.choro.gdpDataset,'oecd');
  assert.deepEqual(result.legend.choro.breaks,[1500]);
});

test('a late response cannot overwrite a newer completed GDP colouring request',async()=>{
  const old=deferred();
  const {api}=harness(file=>file.includes('global')?old.promise:Promise.reject(new Error('Unexpected fetch')));
  api.cache.set('oecd',dataset({USA:1000,BBB:2000},'B units',2023));
  const stale=api.applyChoropleth();
  api.S.gdpDataset='oecd';
  await api.applyChoropleth();
  const latest=plain(api.current());
  old.resolve(dataset({USA:100,BBB:200},'A units',2024));
  await stale;
  assert.deepEqual(plain(api.current()),latest);
});

test('GDP colouring succeeds while population data is absent and never requests it',async()=>{
  const {api,host}=harness();
  api.cache.set('global2024',dataset({USA:100,BBB:200}));
  assert.equal(await api.applyChoropleth(),2);
  assert.equal(host.populationLoads,0);
  assert.deepEqual(plain(api.current()).colors,{USA:'red',BBB:'blue'});
});

test('switching to a GDP source with zero matches clears the previous data classes and their stale legend',async()=>{
  const {api}=harness();
  api.cache.set('global2024',dataset({USA:100,BBB:200},'A units',2024));
  api.cache.set('oecd',dataset({},'B units',2023));
  await api.applyChoropleth();
  api.state.colors.set('hidden-old-area','red');
  api.S.gdpDataset='oecd';
  assert.equal(await api.applyChoropleth(),0);
  const result=plain(api.current());
  assert.deepEqual(result.colors,{});
  assert.equal(result.legend.choro.gdpDataset,'oecd');
  assert.deepEqual(result.legend.choro.cols,[]);
  assert.match(result.legend.title,/2023 \(B units\).*no matching data/);
  assert.deepEqual(result.legend.labels,{});
});

test('a GDP source with one matching area produces one valid class and clears unsupported old classes',async()=>{
  const {api}=harness();
  api.cache.set('global2024',dataset({USA:100,BBB:200},'A units',2024));
  api.cache.set('oecd',dataset({USA:1200},'B units',2023));
  await api.applyChoropleth();api.S.gdpDataset='oecd';
  assert.equal(await api.applyChoropleth(),1);
  const result=plain(api.current());
  assert.deepEqual(result.colors,{USA:'red'});
  assert.deepEqual(result.legend.choro.breaks,[]);
  assert.deepEqual(result.legend.choro.cols,['red']);
  assert.equal(result.legend.labels.red,'all');
  assert.match(result.legend.title,/2023 \(B units\)/);
});

test('an explicit view-only reclassification clears old GDP classes outside its new scale but preserves unrelated manual colours',async()=>{
  const {api}=harness();
  api.cache.set('global2024',dataset({USA:100,BBB:200}));
  await api.applyChoropleth();
  api.nodes.get('BBB').bbox=[100,0,105,5];
  const manual=api.node('CCC');manual.bbox=[110,0,115,5];api.state.colors.set('CCC','green');api.recompute();
  api.S.choroView=true;
  assert.equal(await api.applyChoropleth(),1);
  const result=plain(api.current());
  assert.deepEqual(result.colors,{USA:'red',CCC:'green'});
  assert.deepEqual(result.legend.choro.cols,['red']);
});

function savedGDPMap(api){
  const map=plain(api.project());
  map.cracked=['W'];map.colors={USA:'red'};
  map.style.choroMetric='gdp';map.style.choroView=true;map.style.gdpDataset='global2024';map.style.gdpParent=false;
  map.legend={title:'Authored GDP map',labels:{red:'Under $150',blue:'$150 and above'},order:['red','blue'],pos:[0.1,0.2],choro:{cols:['red','blue'],breaks:[150],metric:'gdp',k:2,got:2,view:true,units:'metric',gdpDataset:'global2024',gdpParent:false}};
  return map;
}

test('import preserves every authored colour and uncoloured area even when all imported regions are newly displayed',async()=>{
  const {api}=harness();
  api.nodes.get('BBB').bbox=[100,0,105,5];api.node('CCC');
  const saved=savedGDPMap(api);
  api.cache.set('global2024',dataset({USA:100,BBB:200,CCC:300}));
  api.state.cracked.clear();api.recompute();
  await api.applyProject(saved);
  assert.deepEqual(plain(api.current()).colors,saved.colors);
  assert.deepEqual(plain(api.project()),saved);
  api.recompute();
  assert.deepEqual(plain(api.current()).colors,saved.colors);
});

test('GDP data arriving after an import does not recolour the saved map inside or outside the view',async()=>{
  const response=deferred();
  const {api}=harness(()=>response.promise);
  api.nodes.get('BBB').bbox=[100,0,105,5];api.node('CCC');
  const saved=savedGDPMap(api);
  api.state.cracked.clear();api.recompute();
  await api.applyProject(saved);
  const pending=api.loadGDP();
  response.resolve(dataset({USA:100,BBB:200,CCC:300}));
  await pending;
  assert.deepEqual(plain(api.project()),saved);
});

test('late GDP data classifies only genuinely new in-view regions created after an import',async()=>{
  const response=deferred();
  const {api}=harness(()=>response.promise);
  api.node('CCC');
  const saved=savedGDPMap(api);
  await api.applyProject(saved);
  const parent=api.nodes.get('USA');
  api.node('USA:1:0','sub',parent);const outside=api.node('USA:1:1','sub',parent);outside.bbox=[100,0,105,5];
  api.state.colors.delete('USA');api.state.colors.set('USA:1:0','red');api.state.colors.set('USA:1:1','red');api.state.cracked.add('USA');api.recompute();
  assert.deepEqual(plain(api.current()).colors,{});
  const pending=api.loadGDP();response.resolve(dataset({USA:100,BBB:200,CCC:400,'USA:1:0':300,'USA:1:1':300}));await pending;
  assert.deepEqual(plain(api.current()).colors,{'USA:1:0':'blue'});
});

test('cracking a GDP-coloured parent clears unsupported children and correctly classifies supported children',async()=>{
  const {api}=harness();
  api.cache.set('global2024',dataset({USA:100,BBB:200,'USA:1:0':300}));
  await api.applyChoropleth();
  const parent=api.nodes.get('USA');
  api.node('USA:1:0','sub',parent);api.node('USA:1:1','sub',parent);
  // These are the inherited colours produced by the existing crack operation.
  api.state.colors.set('USA:1:0','red');api.state.colors.set('USA:1:1','red');api.state.colors.delete('USA');
  api.state.cracked.add('USA');api.recompute();
  const result=plain(api.current());
  assert.equal(result.colors['USA:1:0'],'blue');
  assert.equal(result.colors['USA:1:1'],undefined);
});

test('parent-value inheritance is retained only when the saved GDP colouring explicitly enabled it',async()=>{
  const {api}=harness();
  api.S.gdpParent=true;
  api.cache.set('global2024',dataset({USA:100,BBB:200}));
  await api.applyChoropleth();
  api.node('USA:1:0','sub',api.nodes.get('USA'));api.state.colors.set('USA:1:0','red');api.state.cracked.add('USA');api.recompute();
  assert.equal(plain(api.current()).colors['USA:1:0'],'red');
  api.S.gdpParent=false;
  await api.applyChoropleth();
  assert.equal(plain(api.current()).colors['USA:1:0'],undefined);
});

test('combined areas without compatible source weights do not inherit a member GDP class',async()=>{
  const {api}=harness();
  api.cache.set('global2024',dataset({USA:100,BBB:200}));
  await api.applyChoropleth();
  api.state.combos.set('X:1',{n:'Combined',m:['USA','BBB']});api.state.colors.set('X:1','red');
  api.recompute();
  assert.deepEqual(plain(api.current()).display,['X:1']);
  assert.equal(plain(api.current()).colors['X:1'],undefined);
});

test('merging into a parent with no local observation clears an inherited GDP class',async()=>{
  const {api}=harness();
  const parent=api.nodes.get('USA');api.node('USA:1:0','sub',parent);api.node('USA:1:1','sub',parent);
  api.state.cracked.add('USA');api.recompute();
  api.cache.set('global2024',dataset({'USA:1:0':100,'USA:1:1':200,BBB:300}));
  await api.applyChoropleth();
  api.state.cracked.delete('USA');api.state.colors.set('USA','red');api.recompute();
  assert.equal(plain(api.current()).colors.USA,undefined);
});

test('a failed request for an old source cannot replace the current source coverage with an error',async()=>{
  const old=deferred();
  const {api}=harness(()=>old.promise);
  const pending=api.loadGDP('global2024');
  api.S.gdpDataset='oecd';api.cache.set('oecd',dataset({USA:1000,BBB:2000},'B units',2023));api.syncGDPUI();
  const coverage=api.elements.get('#gdpCoverage').textContent;
  old.reject(new Error('Old source unavailable'));
  await pending;
  assert.equal(api.elements.get('#gdpCoverage').textContent,coverage);
});
