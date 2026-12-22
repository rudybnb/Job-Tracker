/** Offline runner. No database or API calls, no supplier prices.
 * Usage: node --import tsx scripts/recompute-quantity-plan.ts measurement.json
 * Measurement file must contain checked drawingChecks, phaseScope, openItems,
 * an assemblies array, sourceCount, and optional verifiedCalibration flag.
 * That flag requires an independent source/vector verification record;
 * never enable it on raw model output.
 */
import {readFileSync} from 'node:fs';
import {recoverMeasuredTakeoff,costTakeoff,sha} from '../server/drive-intake-core';
import {deriveProfileFloor} from '../server/pdf-vector-measurements';
const path=process.argv[2];
if(!path)throw new Error('Supply a private measurement plan JSON file');
const raw=JSON.parse(readFileSync(path,'utf8'));
if(!Number.isInteger(raw.sourceCount)||raw.sourceCount<1||raw.sourceCount>100)throw new Error('Valid source count required');
const verified=raw.verifiedCalibration===true&&typeof raw.calibrationEvidence==='string'&&raw.calibrationEvidence.trim().length>20;
if(raw.vectorProfile){
 const v=raw.vectorProfile;
 const bytes=readFileSync(v.file);
 if(sha(bytes)!==v.sha256)throw Error('Vector source does not match approved drawing hash');
 if(!Number.isInteger(v.sourceNumber)||v.sourceNumber<1||v.sourceNumber>raw.sourceCount)throw Error('Invalid vector source ordinal');
 const measured=await deriveProfileFloor(bytes,v.sourceNumber,v.pages,v.profile);
 if(!measured.assembly)throw Error('Automatic vector floor could not be uniquely verified; retain the original review');
 const matches=raw.assemblies.filter((a:any)=>a.id===v.replaceAssemblyId&&a.kind==='groundFloor');
 if(matches.length!==1)throw Error('Existing floor assembly must be identified exactly once to prevent double-counting');
 raw.assemblies=raw.assemblies.map((a:any)=>a.id===v.replaceAssemblyId?measured.assembly:a);
}
const takeoff=recoverMeasuredTakeoff(raw,raw.sourceCount,{verifiedCalibration:verified});
const result=costTakeoff(takeoff,[],'offline-quantity-only',new Date());
process.stdout.write(JSON.stringify({takeoff,...result},null,2)+'\n');
