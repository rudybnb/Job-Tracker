/** Conservative, opt-in vector profile. Not an OCR or general plan recognizer.
 * PDF points become provisional metres only after three independent written
 * dimension anchors reconcile. Unknown/ambiguous geometry returns no area. */
type Point=[number,number];type Matrix=[number,number,number,number,number,number];
export type Segment={a:Point;b:Point;color:string};
export type DimensionLabel={metres:number;x:number;y:number;vertical:boolean};
const mul=(a:Matrix,b:Matrix):Matrix=>[a[0]*b[0]+a[2]*b[1],a[1]*b[0]+a[3]*b[1],a[0]*b[2]+a[2]*b[3],a[1]*b[2]+a[3]*b[3],a[0]*b[4]+a[2]*b[5]+a[4],a[1]*b[4]+a[3]*b[5]+a[5]];
const pt=(m:Matrix,x:number,y:number):Point=>[m[0]*x+m[2]*y+m[4],m[1]*x+m[3]*y+m[5]];
const ident:Matrix=[1,0,0,1,0,0];
function colourClose(a:string,b:string){if(!/^#[0-9a-f]{6}$/i.test(a)||!/^#[0-9a-f]{6}$/i.test(b))return false;return [1,3,5].every(i=>Math.abs(parseInt(a.slice(i,i+2),16)-parseInt(b.slice(i,i+2),16))<=8);}
export async function readVectorEvidence(buffer:Buffer,structuralPage:number,dimensionPage:number){
 const {getDocument,OPS}=await import('pdfjs-dist/legacy/build/pdf.mjs');
 const task=getDocument({data:new Uint8Array(buffer),enableXfa:false,stopAtErrors:true});
 try{
  const pdf=await task.promise;
  const read=async(n:number,geometry:boolean)=>{
   if(!Number.isInteger(n)||n<1||n>pdf.numPages)throw new Error('Invalid vector source page');
   const page=await pdf.getPage(n),viewport=page.getViewport({scale:1}).transform as Matrix,segments:Segment[]=[],dimensions:DimensionLabel[]=[];
   for(const item of (await page.getTextContent()).items){
    if(!('str'in item)||!/^\d{4,5}$/.test(item.str.trim()))continue;
    const v=Number(item.str.trim())/1000;if(v<1||v>20)continue;
    const t=item.transform,angle=Math.hypot(t[0],t[1]);if(!angle)continue;
    const u=t[0]/angle,w=t[1]/angle;
    const centre=pt(viewport,t[4]+u*item.width/2-w*item.height/2,t[5]+w*item.width/2+u*item.height/2);
    dimensions.push({metres:v,x:centre[0],y:centre[1],vertical:Math.abs(w)>.9});
   }
   if(geometry){
    const op=await page.getOperatorList(),stack:{m:Matrix;stroke:string;fill:string}[]=[];let m=ident,stroke='#000000',fill='#000000';
    for(let i=0;i<op.fnArray.length;i++){
     const f=op.fnArray[i],a=op.argsArray[i]??[];
     if(f===OPS.save)stack.push({m,stroke,fill});
     else if(f===OPS.restore){const p=stack.pop();if(p){m=p.m;stroke=p.stroke;fill=p.fill;}}
     else if(f===OPS.transform&&a.length===6)m=mul(m,a as Matrix);
     else if(f===OPS.setStrokeRGBColor)stroke=a[0];
     else if(f===OPS.setFillRGBColor)fill=a[0];
     else if(f===OPS.constructPath){
      const [kind,data]=a;if(!data?.[0]||![OPS.stroke,OPS.closeStroke,OPS.fill,OPS.eoFill,OPS.fillStroke,OPS.eoFillStroke,OPS.closeFillStroke,OPS.closeEOFillStroke].includes(kind))continue;
      const color=[OPS.fill,OPS.eoFill].includes(kind)?fill:stroke;const path=data[0] as Float32Array;
      const transform=mul(viewport,m);let prev:Point|null=null,first:Point|null=null;
      for(let j=0;j<path.length;){
       const k=path[j++];
       if(k===0){prev=first=pt(transform,path[j++],path[j++]);}
       else if(k===1){const next=pt(transform,path[j++],path[j++]);if(prev&&Math.hypot(next[0]-prev[0],next[1]-prev[1])>5)segments.push({a:prev,b:next,color});prev=next;}
       else if(k===2){j+=4;prev=pt(transform,path[j++],path[j++]);}
       else if(k===3){j+=2;prev=pt(transform,path[j++],path[j++]);}
       else if(k===4){if(prev&&first&&Math.hypot(first[0]-prev[0],first[1]-prev[1])>5)segments.push({a:prev,b:first,color});prev=first;}
       else break;
      }
     }
     if(segments.length>150000)throw new Error('Vector complexity exceeds review boundary');
    }
   }
   return {segments,dimensions};
  };
  return {structure:await read(structuralPage,true),rear:await read(dimensionPage,false)};
 }finally{await task.destroy();}
}
/** Profile: a three-sided stepped rear extension whose new cavity-wall
 * outlines share a rear edge. Colour/nominal thickness must be verified
 * against the specific drawing's legend, not assumed for arbitrary PDFs. */
export function detectSteppedExtension(input:{structure:{segments:Segment[];dimensions:DimensionLabel[]};rear:{dimensions:DimensionLabel[]}},profile:{wallColor:string;wallThickness:number}){
 if(!(profile.wallThickness>0&&profile.wallThickness<1))throw new Error('Verified wall thickness required');
 const hs=input.structure.segments.filter(s=>colourClose(s.color,profile.wallColor)&&Math.abs(s.a[1]-s.b[1])<.1&&Math.abs(s.a[0]-s.b[0])>65).map(s=>({l:Math.min(s.a[0],s.b[0]),r:Math.max(s.a[0],s.b[0]),y:(s.a[1]+s.b[1])/2}));
 const dims=input.structure.dimensions.filter(x=>!x.vertical);
 const candidates=new Map<string,{upperWidth:number;lowerWidth:number;rearLength:number;scale:number;netArea:number;top:typeof hs[number];bottom:typeof hs[number];step:number;zones:{x1:number;y1:number;x2:number;y2:number}[]}>();
 for(const top of hs)for(const bottom of hs){
  if(top.r-top.l<1.4*(bottom.r-bottom.l)||Math.abs(top.r-bottom.r)>.2||bottom.y-top.y<100)continue;
  const td=dims.filter(d=>Math.abs(d.x-(top.l+top.r)/2)<5&&top.y-d.y>2&&top.y-d.y<35);
  const bd=dims.filter(d=>Math.abs(d.x-(bottom.l+bottom.r)/2)<5&&d.y-bottom.y>2&&d.y-bottom.y<35);
  for(const x of td)for(const y of bd){
   const s1=(top.r-top.l)/x.metres,s2=(bottom.r-bottom.l)/y.metres;if(Math.abs(s1/s2-1)>.003)continue;
   const scale=(s1+s2)/2,groups:DimensionLabel[][]=[];
   for(const d of input.rear.dimensions.filter(d=>d.vertical).sort((a,b)=>a.x-b.x)){const group=groups.at(-1);if(!group||Math.abs(d.x-group[0].x)>10)groups.push([d]);else group.push(d);}
   const rear=groups.filter(g=>g.length>=2).map(g=>g.reduce((n,d)=>n+d.metres,0)).filter(v=>Math.abs((bottom.y-top.y)/scale/v-1)<.003);if(rear.length!==1)continue;
   const offset=profile.wallThickness*scale;
   const match=(a:typeof top,b:typeof top,dy:number)=>Math.abs(a.l-b.l)<.2&&Math.abs(a.r-(b.r-offset))<.3&&Math.abs(a.y-(b.y+dy))<.3;
   const ti=hs.filter(h=>match(h,top,offset)),bi=hs.filter(h=>match(h,bottom,-offset));
   if(!ti.length||!bi.length)continue;
   const vertical=input.structure.segments.filter(s=>colourClose(s.color,profile.wallColor)&&Math.abs(s.a[0]-s.b[0])<.1&&Math.abs(s.a[0]-top.r)<.3&&Math.max(s.a[1],s.b[1])>=top.y&&Math.min(s.a[1],s.b[1])<=bottom.y);
   if(vertical.length<1)continue;
   const steps=input.structure.segments.filter(s=>Math.abs(s.a[1]-s.b[1])<.1&&Math.abs(Math.max(s.a[0],s.b[0])-bottom.l)<.2&&Math.min(s.a[0],s.b[0])<top.l-5&&s.a[1]>top.y+offset&&s.a[1]<bottom.y-offset).map(s=>s.a[1]);
   if(!steps.length||Math.max(...steps)-Math.min(...steps)>.35*scale)continue;
   const step=Math.min(...steps);
   const netArea=((ti[0].r-top.l)*(step-ti[0].y)+(bi[0].r-bottom.l)*(bi[0].y-step))/scale**2;
   if(!(netArea>0))continue;
   const key=[top.l,top.r,top.y,bottom.l,bottom.r,bottom.y,step].map(v=>v.toFixed(2)).join(':');
   const zones=[{x1:0,y1:0,x2:(ti[0].r-top.l)/scale,y2:(step-ti[0].y)/scale},{x1:(bottom.l-top.l)/scale,y1:(step-ti[0].y)/scale,x2:(bi[0].r-top.l)/scale,y2:(bi[0].y-ti[0].y)/scale}];
   candidates.set(key,{upperWidth:x.metres,lowerWidth:y.metres,rearLength:rear[0],scale,netArea,top,bottom,step,zones});
  }
 }
 if(candidates.size!==1)return {status:'reviewRequired' as const,reason:'No unique dimension-calibrated stepped-extension outline',candidateCount:candidates.size};
 return {status:'provisional' as const,...Array.from(candidates.values())[0],note:'Drawing vector estimate only, verify dimensions on site; not construction setting-out.'};
}

/** Automatically derive a floor assembly only for a verified compatible
 * vector profile and matching PROJECT SPECIFIC floor section. No generic
 * construction detail is substituted. Separate future variations stay open. */
export async function deriveProfileFloor(buffer:Buffer,sourceNumber:number,pages:{structure:number;dimension:number;foundation:number;section:number},profile:{wallColor:string;wallThickness:number}){
 const vectors=await readVectorEvidence(buffer,pages.structure,pages.dimension);
 const geometry=detectSteppedExtension(vectors,profile);
 if(geometry.status!=='provisional')return {geometry,assembly:null};
 const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs');
 const task=getDocument({data:new Uint8Array(buffer),enableXfa:false,stopAtErrors:true});
 try{
  const pdf=await task.promise;
  const read=async(n:number)=>(await (await pdf.getPage(n)).getTextContent()).items.flatMap(t=>'str'in t?[t.str]:[]).join(' ').replace(/\s+/g,' ');
  const [foundation,section,structural]=await Promise.all([read(pages.foundation),read(pages.section),read(pages.structure)]);
  // Scope and thickness must come from the project section and its foundation
  // slab note. Generic specs elsewhere remain a review item.
  if(!new RegExp('Proposed '+Math.round(profile.wallThickness*1000)+'mm Cavity Wall','i').test(structural))return {geometry,assembly:null};
  const slab=section.match(/(\d+)\s*mm thick concrete slab/i),hardcore=section.match(/(\d+)\s*mm sand blinded hardcore/i),insulation=section.match(/(\d+)\s*mm (Celotex\s+GA\d+) insulation/i),screed=section.match(/(\d+)\s*mm concrete sand cement screed/i),dpm=section.match(/(\d+)\s*g damp proof membrane/i);
  const reinforced=foundation.match(/(\d+)\s*mm RC (C\d+) Concrete With (A\d+) Mesh as Ground Bearing Slab/i);
  if(!slab||!hardcore||!insulation||!screed||!dpm||!reinforced||Number(slab[1])!==Number(reinforced[1]))return {geometry,assembly:null};
  const depth=(x:string)=>Number(x)/1000;
  const layer=(description:string,unit:'m2'|'m3',d?:number)=>d?{description,unit,depth:d}:{description,unit};
  const layers=[layer(hardcore[1]+' mm sand-blinded hardcore','m3',depth(hardcore[1])),layer(dpm[1]+'g damp proof membrane','m2'),layer(slab[1]+' mm '+reinforced[2]+' ground slab','m3',depth(slab[1])),layer(reinforced[3]+' slab mesh (net area)','m2'),layer(insulation[1]+' mm '+insulation[2]+' floor insulation','m2'),layer(screed[1]+' mm sand cement screed','m3',depth(screed[1]))];
  if(/screed with light reinforcement/i.test(section))layers.push(layer('Light screed reinforcement','m2'));
  if(/VCL should be laid over and under the insulation/i.test(section))layers.push(layer('VCL below insulation','m2'),layer('VCL above insulation','m2'));
  return {geometry,assembly:{id:'verified-vector-floor-'+sourceNumber,kind:'groundFloor',basis:'calibrated',scope:'review',optionLabel:null,supply:'contractor',zones:geometry.zones,layers,evidence:'Source '+sourceNumber+', pages '+pages.structure+', '+pages.dimension+', '+pages.foundation+' and '+pages.section+': two written horizontal and independent rear dimension anchors, compatible vector profile, project-specific floor section and structural slab callout. Provisional budget measurement; verify site dimensions.'}};
 }finally{await task.destroy();}
}
