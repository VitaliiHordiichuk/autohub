import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyMercedesGlass, mercedesFunctionalGroup } from './MercedesGlassClassification.js';
import { detectCustomerProductTypes } from './CustomerProductTypeDetector.js';

test('functional group follows the model digits and accepts formatting and ES suffixes',()=>{
  for(const number of ['A 297 670 96 01','А2976709601','a-297-670-96-01','A166670100164'])assert.equal(mercedesFunctionalGroup(number),'670');
  for(const number of ['B66961524','N000125015019','A297670','2976709601','A2976709601x'])assert.equal(mercedesFunctionalGroup(number),null);
});
const cases=[
 ['A2976709601','Скло лобове','GLASS_WINDSHIELD'],
 ['A166670100164','WINDSCH.SCHEIBE','GLASS_WINDSHIELD'],
 ['A4657202900','Side Window Pane','GLASS_SIDE_WINDOW'],
 ['A2137250110','Бокове скло 213 вживане','GLASS_SIDE_WINDOW'],
 ['A2057250710','Glass Pane','GLASS_SIDE_WINDOW'],
 ['A2057250710','Скло','GLASS_SIDE_WINDOW'],
 ['A2057350710','Стекло','GLASS_SIDE_WINDOW'],
 ['A1567350110','Скло задніх лівих дверей','GLASS_SIDE_WINDOW'],
 ['A2536707100','Скло бокове','GLASS_SIDE_WINDOW'],
 ['A1646700211','Right rear side window','GLASS_SIDE_WINDOW'],
 ['A2226700280','Заднє скло, оригінал у наявності','GLASS_REAR_WINDOW'],
 ['A220670028064','Скло заднє, з підігрівом','GLASS_REAR_WINDOW'],
 ['A2517400257','Rear window','GLASS_REAR_WINDOW'],
 ['A1667800021','Скло панорамного даху','GLASS_ROOF_PANEL'],
 ['A205780002164','Sunroof glass','GLASS_ROOF_PANEL'],
];
for(const [article,name,type] of cases)test(`number + name classify ${article}: ${name}`,()=>{
 const product={article,name,technicalEpcGroups:[article.slice(4,6)]};
 assert.equal(classifyMercedesGlass(product).typeCode,type);
 assert.deepEqual(detectCustomerProductTypes(product),[type]);
});
test('parts sharing glass number groups never become glass',()=>{
 for(const [article,name] of [
  ['A2216708101','Windscreen bonding set'],['A1677251700','Left front sealing rail'],
  ['A2227300219','Window divider'],['A4657250400','Window guide rail'],
  ['A2477801200','Sliding sunroof frame'],['A1246710093','Mounting strip windshield'],
  ['A2107201146','Електропривід склопідйомника'],['A2536707100','Ущільнювач бокового скла'],
  ['A2226700280','Молдинг заднього скла'],['A1667800021','Датчик панорамного даху'],
  ['A1298201566','Скло фари'],['A0998102101','Скло дзеркальне'],
  ['A003990128205','Скло'],['N000125015019','Скло'],
 ])assert.equal(detectCustomerProductTypes({article,name,technicalEpcGroups:[article.slice(4,6)]}).some(t=>t.startsWith('GLASS_')),false,name);
});
test('generic glass, conflicting descriptions or EPC groups require review',()=>{
 for(const p of [
  {article:'A447670010064',name:'Скло'},
  {article:'A2976709601',name:'Скло лобове',technicalEpcGroups:['82']},
  {article:'A2976709601',name:'Скло лобове',technicalEpcGroups:['67','72']},
  {article:'A2976709601',name:'Скло лобове',translations:[{name:'Rear window'}]},
 ])assert.equal(classifyMercedesGlass(p).typeCode,null);
});
