import {z} from 'zod';

/** Measurements are source-linked input, not model-calculated material quantities.
 * All geometry is in metres, square/cubic metres, and counts. No price, waste,
 * productivity or structural design is invented by this engine. */
const positive=z.number().finite().positive().max(1e7);
const nonnegative=z.number().finite().min(0).max(1e7);
const text=z.string().trim().min(1).max(1200);
const basis=z.enum(['stated','calibrated','allowance']);
const phase=z.enum(['shell','closeUp','finishes','handover']);
const scope=z.enum(['base','option','review']);
const supply=z.enum(['contractor','client','unknown','notApplicable']);
const common=z.object({id:z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/),basis,evidence:text,scope,optionLabel:text.nullable().default(null),supply});
const rect=z.object({x1:z.number().finite(),y1:z.number().finite(),x2:z.number().finite(),y2:z.number().finite()}).strict().refine(r=>r.x2>r.x1&&r.y2>r.y1,'Invalid rectangle');
const modular=z.object({length:positive,height:positive,thickness:positive});
const layer=z.object({description:text,depth:positive.optional(),unit:z.enum(['m2','m3'])}).superRefine((v,c)=>{
 if(v.unit==='m3'&&!v.depth)c.addIssue({code:'custom',message:'Volume layer needs depth'});
 if(v.unit==='m2'&&v.depth)c.addIssue({code:'custom',message:'Area layer uses area only; depth belongs in specification'});
});
export const assemblySchema=z.discriminatedUnion('kind',[
 common.extend({kind:z.literal('foundation'),stripRects:z.array(rect).min(1).max(50),padRects:z.array(rect).max(50),depth:positive,stripConcrete:text,padConcrete:text,depthAppliesToAll:z.literal(true),spoilBulking:positive.optional(),reuseVolume:nonnegative.optional()}),
 common.extend({kind:z.literal('padFoundations'),count:z.number().int().positive().max(1000),width:positive,length:positive,depth:positive,concrete:text}),
 common.extend({kind:z.literal('groundFloor'),zones:z.array(rect).min(1).max(50),layers:z.array(layer).min(1).max(25)}),
 common.extend({kind:z.literal('masonry'),externalLength:positive,internalLength:positive,cavityLength:positive,height:positive,openings:z.array(z.object({width:positive,height:positive,count:z.number().int().positive()})).max(50),brickCoverage:positive,blockCoverage:positive,outerLeaf:text,innerLeaf:text,cavityInsulation:text,belowDpcHeight:positive.optional(),brickSize:modular.optional(),blockSize:modular.optional(),ties:z.object({horizontal:positive,vertical:positive,revealVertical:positive}).optional(),wallStartCount:z.number().int().nonnegative().optional()}),
 common.extend({kind:z.literal('flatRoof'),zones:z.array(z.object({span:positive,along:positive})).min(1).max(20),joistCentres:positive,joistDescription:text,deckZones:z.array(rect).min(1).max(50),layers:z.array(layer).min(1).max(25),gutterLength:positive.optional(),firrings:z.boolean().default(false)}),
 common.extend({kind:z.literal('demolition'),length:positive,height:positive,thickness:positive,description:text,openingsArea:nonnegative.optional()}),
 common.extend({kind:z.literal('finish'),phase,area:positive,description:text,labourDescription:text,coats:z.number().int().positive().max(10).optional(),coveragePerLitre:positive.optional(),quantityUnit:z.enum(['m2','litre'])}),
 common.extend({kind:z.literal('linear'),phase,length:positive,description:text,labourDescription:text,plantDescription:text.optional()}),
 common.extend({kind:z.literal('counted'),phase,count:z.number().int().positive().max(10000),description:text,labourDescription:text.optional(),plantDescription:text.optional()}),
 common.extend({kind:z.literal('handover'),description:text,count:z.number().int().positive().max(10000)})
]);
export type Assembly=z.infer<typeof assemblySchema>;
export type QuantityRow={assemblyId:string;workKey:string;phase:z.infer<typeof phase>;category:'MATERIAL'|'LABOUR'|'PLANT';description:string;unit:string;quantity:number;calculation:string;evidence:string;basis:z.infer<typeof basis>;scope:z.infer<typeof scope>;optionLabel:string|null;supply:z.infer<typeof supply>;rateCode:null;pricingStatus:'Quantity only'|'Plant workload only'};
export type QuantityResult={rows:QuantityRow[];unresolved:string[];coverage:{assemblyId:string;kind:Assembly['kind'];count:number}[]};
type Rect=z.infer<typeof rect>;
const round=(v:number)=>Math.round(v*1e6)/1e6;
const num=(v:number)=>String(round(v));
/** Union area, not sum: overlapping strip corners and pad intersections counted once. */
export function unionArea(rectangles:Rect[]):number{
 const xs=Array.from(new Set(rectangles.flatMap(r=>[r.x1,r.x2]))).sort((a,b)=>a-b);let area=0;
 for(let i=1;i<xs.length;i++){
  const x1=xs[i-1],x2=xs[i];
  const intervals=rectangles.filter(r=>r.x1<x2&&r.x2>x1).map(r=>[r.y1,r.y2]).sort((a,b)=>a[0]-b[0]);
  let low=0,high=0,started=false,length=0;
  for(const[a,b]of intervals){if(!started){low=a;high=b;started=true;}else if(a>high){length+=high-low;low=a;high=b;}else high=Math.max(high,b);}
  if(started)length+=high-low;
  area+=(x2-x1)*length;
 }
 return area;
}
export function expandQuantities(raw:unknown):QuantityResult{
 if(!Array.isArray(raw))throw new Error('Quantity assembly list required');
 if(raw.length>150)throw new Error('Too many quantity assemblies');
 const rows:QuantityRow[]=[],unresolved:string[]=[],coverage:QuantityResult['coverage']=[],seen=new Set<string>();
 for(const input of raw){
  const parsed=assemblySchema.safeParse(input);
  if(!parsed.success){unresolved.push('Invalid assembly: '+parsed.error.issues.map(x=>x.path.join('.')||'assembly').join(', '));continue;}
  const a=parsed.data;
  if(seen.has(a.id)){unresolved.push(a.id+': duplicate assembly ID; duplicate excluded.');continue;}seen.add(a.id);
  if(a.scope==='option'&&!a.optionLabel){unresolved.push(a.id+': option has no label.');continue;}
  const start=rows.length;
  const add=(key:string,p:QuantityRow['phase'],category:QuantityRow['category'],description:string,quantity:number,unit:string,calculation:string)=>{
   if(!Number.isFinite(quantity)||quantity<=0){unresolved.push(a.id+' '+key+': invalid or zero resulting quantity.');return;}
   rows.push({assemblyId:a.id,workKey:a.kind+':'+a.id+':'+key,phase:p,category,description,quantity:round(quantity),unit,calculation,evidence:a.evidence,basis:a.basis,scope:a.scope==='option'?'option':a.basis==='stated'?a.scope:'review',optionLabel:a.optionLabel,supply:category==='MATERIAL'?a.supply:'notApplicable',rateCode:null,pricingStatus:category==='PLANT'?'Plant workload only':'Quantity only'});
  };
  const labour=(key:string,p:QuantityRow['phase'],desc:string,q:number,u:string,calc:string)=>add(key,p,'LABOUR',desc,q,u,calc);
  const plant=(key:string,p:QuantityRow['phase'],desc:string,q:number,u:string,calc:string)=>add(key,p,'PLANT',desc,q,u,calc);
  const material=(key:string,p:QuantityRow['phase'],desc:string,q:number,u:string,calc:string)=>add(key,p,'MATERIAL',desc,q,u,calc);
  const needs=(label:string)=>unresolved.push(a.id+': '+label);
  switch(a.kind){
   case 'foundation': {
    const all=unionArea([...a.stripRects,...a.padRects]),strips=unionArea(a.stripRects),pads=all-strips;
    const v=all*a.depth;
    if(strips>0)material('strips','shell',a.stripConcrete,strips*a.depth,'m3',num(strips)+' m2 net strip union × '+a.depth+' m depth');
    if(pads>0)material('pads','shell',a.padConcrete,pads*a.depth,'m3',num(pads)+' m2 incremental pad area after overlaps × '+a.depth+' m depth');
    labour('dig','shell','Excavate strip and pad foundations',v,'m3',num(all)+' m2 union × '+a.depth+' m depth');
    labour('place','shell','Place foundation concrete',v,'m3','Net trench and pad fill '+num(v)+' m3');
    plant('excavation','shell','Excavation plant workload',v,'m3','Net excavation; machine selection/hire duration unconfirmed');
    plant('delivery','shell','Concrete placement and delivery workload',v,'m3','Net concrete, no pump/truck count assumed');
    if(a.spoilBulking!==undefined&&a.reuseVolume!==undefined&&a.reuseVolume<=v)plant('spoil','shell','Loose spoil disposal workload',(v-a.reuseVolume)*a.spoilBulking,'m3','('+num(v)+' − '+a.reuseVolume+') × '+a.spoilBulking+' bulking');
    else needs('spoil disposal requires confirmed reuse/bulking; plant hire and concrete delivery method need logistics.');
    break;
   }
   case 'padFoundations': {
    const v=a.count*a.width*a.length*a.depth;
    material('concrete','shell',a.concrete,v,'m3',a.count+' × '+a.width+' × '+a.length+' × '+a.depth);
    labour('dig','shell','Excavate pad foundations',v,'m3','Gross nominal pad volume; overlaps with strips not deducted');
    labour('place','shell','Place pad concrete',v,'m3','Gross nominal pad volume');
    plant('excavation','shell','Pad excavation plant workload',v,'m3','Nominal volume; hire duration unconfirmed');
    needs('gross pad-only quantity; reconcile strip overlaps before adding to a strip assembly.');
    break;
   }
   case 'groundFloor': {
    const area=unionArea(a.zones);
    for(const [i,l] of Array.from(a.layers.entries())){
     const q=l.unit==='m3'?area*l.depth!:area;
     const calc=l.unit==='m3'?num(area)+' m2 × '+l.depth+' m':num(area)+' m2 net floor area';
     material('layer-'+i,'shell',l.description,q,l.unit,calc);
     labour('install-'+i,'shell','Install '+l.description,q,l.unit,calc);
     if(l.unit==='m3')plant('place-'+i,'shell','Delivery/placement workload: '+l.description,q,l.unit,calc+'; plant not yet selected');
    }
    needs('laps, edge insulation, pack rounding and wastage require product/layout evidence.');
    break;
   }
   case 'masonry': {
    const openings=a.openings.reduce((s,o)=>s+o.width*o.height*o.count,0);
    const outer=a.externalLength*a.height-openings,inner=a.internalLength*a.height-openings,cavity=a.cavityLength*a.height-openings;
    if(Math.min(outer,inner,cavity)<=0||a.openings.some(o=>o.height>a.height)){needs('opening dimensions exceed wall geometry.');break;}
    for(const [key,name,area,coverage,length] of [['brick',a.outerLeaf,outer,a.brickCoverage,a.externalLength],['block',a.innerLeaf,inner,a.blockCoverage,a.internalLength]] as const){
     material(key,'shell',name,area*coverage,'each',num(length)+' m × '+a.height+' m − '+num(openings)+' m2 = '+num(area)+' m2 × '+coverage+' units/m2; no waste/rounding');
     labour(key+'work','shell','Lay '+name,area,'m2',num(area)+' m2 net leaf face');
    }
    for(const [key,area,coverage,size] of [['brick',outer,a.brickCoverage,a.brickSize],['block',inner,a.blockCoverage,a.blockSize]] as const){
     if(!size){needs(key+' mortar volume requires exact modular unit size.');continue;}
     const v=area*size.thickness-area*coverage*size.length*size.height*size.thickness;
     if(v>0)material(key+'-mortar','shell','Mortar to '+key+' leaf (net wet volume)',v,'m3',num(area)+' m2 × '+size.thickness+' m leaf minus unit solid volumes; mix/waste separately');
     else needs(key+' mortar geometry inconsistent with modular coverage.');
    }
    material('dpc-outer','shell','DPC to outer leaf',a.externalLength,'m','Measured outer leaf length; laps and thresholds to confirm');
    material('dpc-inner','shell','DPC to inner leaf',a.internalLength,'m','Measured inner leaf length; laps and thresholds to confirm');
    if(a.wallStartCount)material('starters','shell','Wall starter system',a.wallStartCount,'each','Documented new-to-existing junction count');
    if(openings>0)material('cavity-tray','shell','Cavity tray to openings (net run)',a.openings.reduce((s,o)=>s+o.width*o.count,0),'m','Opening widths only; end allowances/details not ordered');
    if(a.ties){
     const field=Math.ceil(cavity/(a.ties.horizontal*a.ties.vertical));
     const reveals=a.openings.reduce((s,o)=>s+2*o.count*(Math.ceil(o.height/a.ties!.revealVertical)+1),0);
     material('ties','shell','Stainless cavity wall ties (field + reveal allowance)',field+reveals,'each','ceil('+num(cavity)+' / ('+a.ties.horizontal+' × '+a.ties.vertical+')) + '+reveals+' reveal-position allowance; actual staggered layout and overlap to verify');
    }else needs('tie spacing and extra reveal ties not specified.');
    material('insulation','shell',a.cavityInsulation,cavity,'m2',num(a.cavityLength)+' × '+a.height+' − '+num(openings));
    labour('insulate','shell','Install cavity insulation',cavity,'m2','Net cavity area');
    if(a.belowDpcHeight) {
      material('engineering-brick','shell','Engineering brick below DPC',a.externalLength*a.belowDpcHeight*a.brickCoverage,'each',num(a.externalLength)+' m × '+a.belowDpcHeight+' m × '+a.brickCoverage+' units/m2');
      labour('below-dpc','shell','Lay below-DPC brickwork',a.externalLength*a.belowDpcHeight,'m2','Below-DPC exterior leaf only');
    }else needs('below-DPC wall height not measured.');
    plant('access','shell','Masonry access workload',outer,'m2','Measured face area, not a scaffold design or hire duration');
    needs('Mortar mix/waste, tie and cavity-tray layout, DPC laps, weeps, padstones and pack rounding require confirmation.');
    break;
   }
   case 'flatRoof': {
    const area=unionArea(a.deckZones);let joists=0,linear=0;
    for(const z of a.zones){const count=Math.ceil(z.along/a.joistCentres)+1;joists+=count;linear+=count*z.span;}
    material('joist','shell',a.joistDescription,joists,'each',a.zones.map(z=>'ceil('+z.along+'/'+a.joistCentres+')+1').join(' + ')+'; separate zones; '+num(linear)+' m clear-span reference, not a second buying item; bearings/cut lengths and end supports unconfirmed.');
    labour('joist-fit','shell','Install flat-roof joists',joists,'each','Calculated positions, not stock lengths');
    if(a.firrings){material('firrings','shell','Roof firrings (one per provisional joist line)',joists,'each','Calculated joist positions; profile and cut length to verify');labour('firring-fit','shell','Form and fix firrings',joists,'each','Calculated joist positions');}
    for(const [i,l]of Array.from(a.layers.entries())){
     const q=l.unit==='m3'?area*l.depth!:area;
     material('roof-layer-'+i,'shell',l.description,q,l.unit,num(area)+' m2 plan '+(l.unit==='m3'?'× '+l.depth+' m':'area'));
     labour('roof-install-'+i,'shell','Install '+l.description,q,l.unit,'Net roof zone area; laps/fall allowance not included');
    }
    plant('roof-access','shell','Roof access workload',area,'m2','Plan area; scaffold platform and hire duration not designed');
    if(a.gutterLength){material('gutter','shell','Gutter run',a.gutterLength,'m','Measured gutter length');labour('gutter-fit','shell','Install gutter',a.gutterLength,'m','Measured gutter length');}
    needs('check roof joist bearings, edge sharing, cut lengths, firrings, upstands, outlets, fall and waterproofing waste before ordering.');
    break;
   }
   case 'demolition':{
    if(a.openingsArea===undefined){
      labour('gross-demolition','shell',a.description+' (gross inspection workload only)',a.length*a.height,'m2',a.length+' × '+a.height+'; existing openings not deducted, not pricing quantity');
      needs('existing opening dimensions missing; net demolition and solid waste withheld.');break;
    }
    const area=a.length*a.height-a.openingsArea;
    if(area<=0){needs('opening area exceeds demolition wall.');break;}
    labour('demolish','shell',a.description,area,'m2',a.length+' × '+a.height+' − '+a.openingsArea+' openings');
    plant('demolished-volume','shell','Solid demolition removal workload',area*a.thickness,'m3',num(area)+' m2 × '+a.thickness+' m; exclude bulking/skip count');
    needs('temporary works design, removal methods and spoil/debris disposal capacity require site confirmation.');
    break;
   }
   case 'finish':{
    if(a.quantityUnit==='litre'&&(!a.coats||!a.coveragePerLitre)){needs('coats and verified product coverage required for litres; labour measured area only.');}
    else material('finish',a.phase,a.description,a.quantityUnit==='litre'?a.area*a.coats!/a.coveragePerLitre!:a.area,a.quantityUnit,a.quantityUnit==='litre'?a.area+' m2 × '+a.coats+' coats / '+a.coveragePerLitre+' m2/litre':a.area+' m2 net measured area');
    labour('fit',a.phase,a.labourDescription,a.area,'m2',a.area+' m2 net work area'+(a.coats?' × '+a.coats+' coats specified':''));
    needs('product packs, trims, preparation and wastage need scope and specification.');
    break;
   }
   case 'linear': material('material',a.phase,a.description,a.length,'m','Measured run '+a.length+' m');labour('fit',a.phase,a.labourDescription,a.length,'m','Measured run');if(a.plantDescription)plant('plant',a.phase,a.plantDescription,a.length,'m','Measured workload; no hire days assumed');break;
   case 'counted':material('material',a.phase,a.description,a.count,'each','Documented count');if(a.labourDescription)labour('fit',a.phase,a.labourDescription,a.count,'each','Documented count');if(a.plantDescription)plant('plant',a.phase,a.plantDescription,a.count,'each','Handling workload, not hire quantity');break;
   case 'handover':labour('handover','handover',a.description,a.count,'job','Documented job count; person-days to be confirmed');break;
  }
  if(a.basis!=='stated')needs('provisional '+a.basis+' measurements; verify before quote or order.');
  coverage.push({assemblyId:a.id,kind:a.kind,count:rows.length-start});
 }
 return {rows,unresolved,coverage};
}

/** A measured workload is not a crew/hire booking. Convert only using
 * an explicit, dated method/productivity assumption; group by the actual
 * sequential booking window before rounding, never per resource line. */
const bookingMethodSchema=z.object({
 workKey:z.string().min(1),unit:z.string().min(1),category:z.enum(['LABOUR','PLANT']),
 group:z.string().min(1),description:text,quantityPerDay:positive,
 crewSize:z.number().int().positive().max(100).optional(),
 sequence:z.literal('sequential'),source:text,status:z.enum(['approved','provisional'])
}).strict().superRefine((v,c)=>{
 if(v.category==='LABOUR'&&!v.crewSize)c.addIssue({code:'custom',message:'Labour crew size required'});
 if(v.category==='PLANT'&&v.crewSize)c.addIssue({code:'custom',message:'Plant has no crew size'});
});
export function deriveWorkBookings(rows:QuantityRow[],rawMethods:unknown){
 const methods=z.array(bookingMethodSchema).max(500).parse(rawMethods);
 const byKey=new Map<string,typeof methods[number]>();
 const conflicts=new Set<string>();
 for(const m of methods){if(byKey.has(m.workKey))conflicts.add(m.workKey);else byKey.set(m.workKey,m);}
 const groups=new Map<string,{category:'LABOUR'|'PLANT';description:string;crewSize:number|undefined;days:number;personDays:number;source:string[];workKeys:string[];provisional:boolean}>();
 const unresolved:string[]=[];
 for(const row of rows.filter(r=>r.category!=='MATERIAL')){
  const method=byKey.get(row.workKey);
  if(!method||conflicts.has(row.workKey)||method.category!==row.category||method.unit!==row.unit){
   unresolved.push(row.workKey+': no unique unit-matched productivity and booking method; '+row.quantity+' '+row.unit+' workload retained.');
   continue;
  }
  const days=row.quantity/method.quantityPerDay;
  const groupKey=method.category+':'+method.group;
  const group=groups.get(groupKey)??{category:method.category,description:method.description,crewSize:method.crewSize,days:0,personDays:0,source:[],workKeys:[],provisional:false};
  if(group.crewSize!==method.crewSize||group.description!==method.description){unresolved.push(groupKey+': inconsistent booking method; whole group withheld.');group.provisional=true;group.workKeys.push('INVALID');groups.set(groupKey,group);continue;}
  group.days+=days;group.personDays+=days*(method.crewSize??0);group.source.push(method.source);group.workKeys.push(row.workKey);
  group.provisional ||= method.status!=='approved'||row.basis!=='stated'||row.scope==='review';
  groups.set(groupKey,group);
 }
 const bookings=Array.from(groups.entries()).filter(([,g])=>!g.workKeys.includes('INVALID')).map(([key,g])=>({key,category:g.category,description:g.description,crewSize:g.crewSize,netDays:round(g.days),bookedDays:Math.ceil(g.days),personDays:g.category==='LABOUR'?round(g.personDays):null,bookedPersonDays:g.category==='LABOUR'?Math.ceil(g.days)*g.crewSize!:null,methodEvidence:Array.from(new Set(g.source)),workKeys:g.workKeys,provisional:g.provisional}));
 return {bookings,unresolved};
}
