// Local observations only. Nothing here can write an estimate or approve a quantity.
export type PageRead = {file:number; page:number; name:string; roles:string[]; materials:string[]; notes:string[]; limited:boolean; read:boolean}
export type Mark = {id:string; width:number; height:number; page:PageRead; kind:'window'|'door'|'lantern'}
export type PackRead = {pages:PageRead[]; marks:Mark[]; pads:{id:string;mm:number[];page:PageRead}[]; warnings:string[]; hashes:string[]}
export const newRead=():PackRead=>({pages:[],marks:[],pads:[],warnings:[],hashes:[]})
const terms: [string,RegExp][]=[
  ['Existing',/\bexisting (?:ground|first|second|floor(?! level)|roof|plan|elevation|layout|section|front|rear|side|loft)/i],
  ['Proposed',/\bproposed (?:ground|first|second|floor|roof|plan|elevation|layout|section|front|rear|side|left|right|loft|foundation)/i],
  ['Removal',/\bdemolish(?:ed)?\b|\bto be removed\b|\bstrip[- ]out\b/i],
  ['Plan',/\bplans?\b/i],['Elevation',/\belevations?\b/i],['Section',/\bsection [a-z]\s*[-–]?\s*[a-z]\b/i],
  ['Structure',/\b(?:beam schedule|structural calculations?|structural layout|pad foundation|reinforcement schedule|bearing pressure|foundation plan)\b/i],
  ['Ground floor',/\bground (?:& first )?floor\b/i],['First floor',/\bfirst floor\b/i],
  ['Loft / roof',/\b(?:loft|roof plan|dormer|rafters?)\b/i]
]
const material=/\b(?:steel|S275|S355|UC\s*\d+|UB\s*\d+|C(?:16|20|24|25|30|32|35|40)|concrete|A(?:142|193|252|393)|DPC|DPM|VCL|PIR|timber|bricks?|brickwork|blockwork|mortar|plasterboard|insulation|render|joists?|rafters?|battens?|tiles?|felt|glass|GRP|EPDM|screed|plywood|OSB|lintels?|padstones?|gutter[s]?|rooflights?|FD30S?)\b/gi
const measures=/\b\d+(?:[.,]\d+)?\s*(?:mm\b|sqm\b|m[²³]|m[23]\b|°)|\b\d{2,5}\s*[x×]\s*\d{2,5}(?:\s*[x×]\s*\d{2,5})?(?:\s*mm)?\b|\b(?:new|existing|proposed)\s+(?:door|window|wall|stair|beam|roof lantern)|\b(?:demolish(?:ed)?|to be removed|foundation|wall construction|lintel|bearing|insulation|drainage|rafter|screed|blockwork|concrete|FD30)\b/gi
export function observe(pack:PackRead,file:number,name:string,page:number,raw:string,limited=false){
  const text=raw.slice(0,160000).replace(/\s+/g,' ').trim()
  const sheet:PageRead={file,name,page,roles:terms.filter(([,re])=>re.test(text)).map(([s])=>s),
    materials:Array.from(new Set(Array.from(text.matchAll(material),m=>m[0].toUpperCase()))).slice(0,40),
    notes:[],read:/[a-z0-9]/i.test(text),limited:limited||raw.length>160000}
  pack.pages.push(sheet)
  let end=-1
  for(const m of Array.from(text.matchAll(measures))){
    if((m.index ?? 0)<end)continue
    if(sheet.notes.length>=24)break
    end=m.index!+m[0].length+55
    sheet.notes.push(text.slice(Math.max(0,m.index!-34),end))
  }
  for(const m of Array.from(text.matchAll(/\b(?:pad foundation|foundation pad|new pad)\s+([A-Z]{1,3}\d+[A-Z]?)\s*[:–-]?\s*C30\s+(?:mass\s+)?concrete(?:\s+foundation)?\s+(\d{3,5})\s*[x×]\s*(\d{3,5})\s*[x×]\s*(\d{3,5})\s*mm\b/gi))){
    if(pack.pads.length<200)pack.pads.push({id:m[1].toUpperCase(),mm:m.slice(2).map(Number),page:sheet})
    else sheet.limited=true
  }
  const add=(id:string,w:number,h:number,kind:Mark['kind'])=>{
    if(pack.marks.length>=600){sheet.limited=true;return}
    if(w>0&&h>0&&Number.isInteger(w)&&Number.isInteger(h))pack.marks.push({id,width:w,height:h,page:sheet,kind})
  }
  // Match a tag only beside a complete dimension pair. Never infer missing heights or count a legend as a unit.
  if(/\blegend only\b|\bsymbol key\b/i.test(text))return
  for(const m of Array.from(text.matchAll(/\b((?:EXT[- ]?)?([WD])T?[- ]?\d{1,3}[A-Z]?)\s*[:=]?\s*(\d{3,5})\s*(?:mm)?\s*[x×]\s*(\d{3,5})\b(?!\s*(?:mm)?\s*[x×]\s*\d)/gi))){
    add(m[1].toUpperCase().replaceAll(' ','-'),Number(m[3]),Number(m[4]),m[2].toUpperCase()==='W'?'window':'door')
  }
  for(const m of Array.from(text.matchAll(/\b(?:new|proposed)\s+roof lantern(?:,?\s+showing)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(mm|m)?\s*[x×]\s*(\d+(?:\.\d+)?)\s*(mm|m)\b/gi))){
    const mm=(v:string,u:string)=>Number(v)*(u.toLowerCase()==='m'?1000:1)
    add('Roof lantern',mm(m[1],m[2]||m[4]),mm(m[3],m[4]),'lantern')
  }
}
export function groupMarks(pack:PackRead){
  const groups=new Map<string,Mark[]>()
  for(const m of pack.marks){const row=groups.get(m.id)??[];row.push(m);groups.set(m.id,row)}
  return Array.from(groups).map(([id,list])=>{
    const {width,height,kind}=list[0]
    const unique=new Set(list.map(m=>m.width+'x'+m.height)).size===1
    const plans=list.filter(m=>m.page.roles.includes('Proposed')&&m.page.roles.includes('Plan')&&!m.page.roles.includes('Elevation'))
    const elevations=list.filter(m=>m.page.roles.includes('Proposed')&&m.page.roles.includes('Elevation')&&!m.page.roles.includes('Plan'))
    const independent=plans.length===1&&elevations.length===1&&list.length===2
    const issue=!unique?'Dimensions conflict':list.some(m=>m.page.roles.includes('Existing'))?'Existing or mixed scope':
      !independent?'Check repeated tags, plan and elevation':list.some(m=>!m.page.read||m.page.limited)?'Evidence limited':'Two views agree on size'
    return {id,list,width,height,kind,unique,issue,area:unique?width*height/1e6:null}
  })
}
export type SavedLine={category:string;scope:string;supply?:string;description:string;unit:string;quantity:number;unitPence:number|null;totalPence:number|null;rateSource?:string;calculation?:string;pricingStatus?:string;quantityReviewRequired?:boolean}
export function breakdown(rows:SavedLine[]){
  return ['MATERIAL','LABOUR','PLANT'].map(category=>{
    const items=rows.filter(r=>r.category===category&&r.scope==='base'&&!r.quantityReviewRequired&&
      !(category==='MATERIAL'&&r.supply!=='contractor')&&r.rateSource&&r.quantity>0&&
      Number.isSafeInteger(r.unitPence)&&Number.isSafeInteger(r.totalPence)&&(r.unitPence??0)>0&&(r.totalPence??0)>0&&
      Math.round(r.quantity*r.unitPence!)===r.totalPence)
    return {category,items,pence:items.length?items.reduce((v,i)=>v+i.totalPence!,0):null}
  })
}

export function padGroups(pack:PackRead){
  return Array.from(new Set(pack.pads.map(p=>p.id)),id=>{
    const items=pack.pads.filter(p=>p.id===id)
    const first=items[0]
    const same=items.every(p=>p.mm.join('x')===first.mm.join('x'))
    return {first,items,same}
  })
}

// Keep price illustrations independent from office rates, saved rows and variations.
// A quoted unit is never extrapolated to a pack or treated as order stock.
export function illustrations(pack:PackRead){
  const result:{name:string;math:string;lo:number;hi:number;source:string;url:string}[]=[]
  if(pack.warnings.length||pack.pages.some(p=>!p.read||p.limited)||!pack.pages.length)return result
  for(const row of groupMarks(pack)){
    if(row.issue==='Two views agree on size'&&row.kind==='window')
      result.push({name:row.id+' · domestic casement fitting',math:'1 opening × £90–£230, fitting only if new',lo:90,hi:230,
        source:'Window Fitters',url:'https://windowfitters.uk/upvc-windows'})
  }
  for(const group of padGroups(pack)){
    const p=group.first
    if(!group.same||p.mm.some(v=>v<=0)||group.items.some(x=>x.page.roles.includes('Existing')))continue
    if(group.items.length>1&&!group.items.some(x=>x.page.roles.includes('Plan')&&x.page.roles.includes('Structure')))continue
    const m3=p.mm.reduce((a,b)=>a*b,1)/1e9
    result.push({name:p.id+' · C30 per pad',math:m3+' m³ × £125–£160/m³, before deductions and delivery',lo:125*m3,hi:160*m3,
      source:'MixIt',url:'https://mixit.co.uk/concrete-types/c30-concrete/'})
  }
  return result
}
