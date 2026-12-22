import {test} from 'node:test';
import assert from 'node:assert/strict';
import {expandQuantities,unionArea,deriveWorkBookings} from '../server/quantity-engine';
const base={id:'example',basis:'stated',evidence:'Source 1 page 1 dimensions',scope:'base',supply:'contractor'};
const box=(x1:number,y1:number,x2:number,y2:number)=>({x1,y1,x2,y2});
const line=(rows:any[],word:string)=>rows.find(r=>r.description===word);
test('three 800×800×1000 pads: 1.92 m3; change geometry, not fixed output',()=>{
 let a={...base,kind:'padFoundations',count:3,width:.8,length:.8,depth:1,concrete:'C30 pads'};
 let r=expandQuantities([a]);
 assert.equal(line(r.rows,'C30 pads').quantity,1.92);
 assert.equal(line(r.rows,'Excavate pad foundations').quantity,1.92);
 assert.equal(line(r.rows,'Pad excavation plant workload').quantity,1.92);
 const exact=expandQuantities([{...base,kind:'foundation',depth:1,depthAppliesToAll:true,stripConcrete:'C30 strip',padConcrete:'C30 pads',stripRects:[box(0,0,.8,.8)],padRects:[box(2,0,2.8,.8),box(4,0,4.9,.8)]}]);
 assert.equal(line(exact.rows,'Excavate strip and pad foundations').quantity,2);
});
test('overlapping wall strips and pads counted once, concrete equals excavation',()=>{
 const r=expandQuantities([{...base,kind:'foundation',depth:1,depthAppliesToAll:true,stripConcrete:'strip',padConcrete:'pad',stripRects:[box(0,0,4,.6),box(3.4,0,4,3)],padRects:[box(3.2,.1,4,.9)]}]);
 assert.ok(Math.abs(unionArea([box(0,0,4,.6),box(3.4,0,4,3)])-3.84)<1e-9);
 const total=r.rows.filter(x=>x.category==='MATERIAL').reduce((s,x)=>s+x.quantity,0);
 assert.ok(Math.abs(total-3.9)<1e-9);assert.equal(line(r.rows,'Excavate strip and pad foundations').quantity,3.9);
});
test('L-shaped net floor area is not the bounding box; volumes derive from thickness',()=>{
 const a={...base,kind:'groundFloor',zones:[box(0,0,4,3),box(2,3,4,6)],layers:[{description:'slab',unit:'m3',depth:.15},{description:'insulation',unit:'m2'}]};
 const r=expandQuantities([a]);assert.equal(line(r.rows,'slab').quantity,2.7);assert.equal(line(r.rows,'insulation').quantity,18);
 assert.equal(line(r.rows,'Install slab').quantity,2.7);
});
test('masonry net area deducts openings once per leaf; impossible opening withheld',()=>{
 const a={...base,kind:'masonry',externalLength:10,internalLength:9.2,cavityLength:9.6,height:2.4,openings:[{width:2,height:2,count:1}],brickCoverage:60,blockCoverage:10,outerLeaf:'brick',innerLeaf:'block',cavityInsulation:'insulation'};
 const r=expandQuantities([a]);assert.equal(line(r.rows,'brick').quantity,1200);assert.equal(line(r.rows,'block').quantity,180.8);
 assert.equal(expandQuantities([{...a,openings:[{width:2,height:3,count:1}]}]).rows.length,0);
});
test('roof deck and clear ceiling are independent geometry; joists not duplicated as metres',()=>{
 const r=expandQuantities([{...base,kind:'flatRoof',zones:[{span:3.5,along:3},{span:1.5,along:3}],deckZones:[box(0,0,4,3),box(2,3,4,6)],joistCentres:.4,joistDescription:'C24 joists',layers:[{description:'deck',unit:'m2'}],firrings:true}]);
 assert.equal(line(r.rows,'C24 joists').quantity,18);assert.equal(line(r.rows,'deck').quantity,18);
 assert.equal(r.rows.filter(x=>x.description.includes('C24 joists')).length,1);
});
test('invalid sources/negative inputs and duplicate IDs do not become priced work',()=>{
 const a={...base,kind:'padFoundations',count:3,width:.8,length:.8,depth:1,concrete:'C30'};
 const r=expandQuantities([a,a,{...a,id:'bad',depth:-1}]);assert.equal(r.coverage.length,1);assert.equal(r.unresolved.filter(x=>x.includes('duplicate')||x.includes('Invalid')).length,2);
});
test('no invented days; unit-matched method derives workload and rounds only once per hire group',()=>{
 const r=expandQuantities([{...base,kind:'padFoundations',count:3,width:.8,length:.8,depth:1,concrete:'C30'}]);
 assert.equal(deriveWorkBookings(r.rows,[]).bookings.length,0);
 const labour=r.rows.filter(x=>x.category==='LABOUR');
 const methods=labour.map(x=>({workKey:x.workKey,unit:x.unit,category:'LABOUR',group:'groundwork-gang-one-window',description:'Two-person groundworks gang',quantityPerDay:3,crewSize:2,sequence:'sequential',source:'Synthetic fixture only',status:'provisional'}));
 const res=deriveWorkBookings(r.rows,methods);assert.equal(res.bookings.length,1);assert.equal(res.bookings[0].netDays,1.28);assert.equal(res.bookings[0].bookedDays,2);assert.equal(res.bookings[0].bookedPersonDays,4);
});
test('client-supplied material remains separate from fit labour, no fake paint litres',()=>{
 const a={...base,kind:'finish',phase:'finishes',supply:'client',area:20,description:'paint',labourDescription:'apply paint',quantityUnit:'litre'};
 let r=expandQuantities([a]);assert.equal(r.rows.length,1);assert.equal(r.rows[0].category,'LABOUR');assert.match(r.unresolved[0],/coverage/);
 r=expandQuantities([{...a,coats:2,coveragePerLitre:10}]);assert.equal(line(r.rows,'paint').quantity,4);assert.equal(line(r.rows,'paint').supply,'client');assert.equal(line(r.rows,'apply paint').supply,'notApplicable');
});
test('measurement-only takeoff pipeline recalculates, rejects raw model resources and unverified calibration',async()=>{
 const {recoverMeasuredTakeoff,costTakeoff}=await import('../server/drive-intake-core');
 const check={status:'partial',evidence:'Source 1 page 1'};
 const input={drawingChecks:{planning:check,existing:check,proposed:check,structural:check},phaseScope:{shell:'Foundation',closeUp:'Open',finishes:'Open',handover:'Open'},openItems:[],lines:[{description:'model hallucination'}],
 assemblies:[{...base,kind:'padFoundations',count:3,width:.8,length:.8,depth:1,concrete:'C30 pads'},{...base,id:'calibrated-floor',kind:'groundFloor',basis:'calibrated',zones:[box(0,0,3,4)],layers:[{description:'slab',unit:'m3',depth:.15}]},{...base,id:'invalid',kind:'padFoundations',count:2,width:.8,length:.8,depth:1,concrete:'C30',evidence:'Source 99 page 1'}]};
 const r=recoverMeasuredTakeoff(input,1);assert.equal(line(r.lines,'C30 pads').quantity,1.92);assert.equal(r.quantityPlan?.assemblies.length,1);assert.ok(r.lines.every(x=>x.scope==='review'));
 assert.ok(!r.lines.some(x=>x.description==='model hallucination'));assert.match(r.openItems.join(' '),/calibration has not been/);
 const v=recoverMeasuredTakeoff(input,1,{verifiedCalibration:true});assert.equal(line(v.lines,'slab').quantity,1.8);assert.equal(v.quantityPlan?.assemblies.length,2);assert.equal(costTakeoff(v,[],'test',new Date()).estimate,null);
});
test('vector profile needs two written x anchors and a matching independent rear dimension chain',async()=>{
 const {detectSteppedExtension}=await import('../server/pdf-vector-measurements');
 const color='#4554a5';
 const s=(x1:number,y1:number,x2:number,y2:number,c=color)=>({a:[x1,y1] as [number,number],b:[x2,y2] as [number,number],color:c});
 const segments=[s(100,100,329.9185,100),s(216.5185,470.4778,329.9185,470.4778),s(329.9185,100,329.9185,470.4778),s(100,117.01,312.9085,117.01),s(216.5185,453.4678,312.9085,453.4678),s(30,285,216.5185,285,'#777777')];
 const dimensions=[{metres:4.055,x:215,y:90,vertical:false},{metres:2,x:273.2185,y:480,vertical:false}];
 const rear=[{metres:1.517,x:700,y:100,vertical:true},{metres:3.5,x:700,y:180,vertical:true},{metres:1.517,x:700,y:300,vertical:true}];
 const valid=detectSteppedExtension({structure:{segments,dimensions},rear:{dimensions:rear}},{wallColor:color,wallThickness:.3});
 assert.equal(valid.status,'provisional');
 assert.equal(detectSteppedExtension({structure:{segments,dimensions},rear:{dimensions:rear.slice(1)}},{wallColor:color,wallThickness:.3}).status,'reviewRequired');
 assert.equal(detectSteppedExtension({structure:{segments,dimensions},rear:{dimensions:rear}},{wallColor:'#ff0000',wallThickness:.3}).status,'reviewRequired');
});
test('offline plan envelope requires exact intake, fingerprints, source count and calibration evidence',async()=>{
 const {parseOfflineQuantityPlan}=await import('../server/drive-intake-worker');
 const {gzipSync}=await import('node:zlib');
 const encode=(x:unknown)=>gzipSync(JSON.stringify(x)).toString('base64');
 const plan={intakeId:'f7d3a39a-346e-4d3f-9706-f83de77d1a20',inputFingerprint:'a'.repeat(64),priorResultHash:'b'.repeat(64),sourceCount:1,calibrationEvidence:'Verified synthetic vector fixture',measurements:{assemblies:[]}};
 assert.deepEqual(parseOfflineQuantityPlan(encode(plan)),plan);
 for(const p of [{...plan,priorResultHash:'invalid'},{...plan,sourceCount:0},{...plan,calibrationEvidence:''},{...plan,extra:true}])assert.equal(parseOfflineQuantityPlan(encode(p)),undefined);
 assert.equal(parseOfflineQuantityPlan('not gzip'),undefined);
});
