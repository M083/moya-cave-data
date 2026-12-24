import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {appendFileSync} from 'node:fs';
import {addDays,slotPath,dayNumber} from './calendar.mjs';
import {checkSeams} from './seams.mjs';
import {checkRoute} from './check-route.mjs';

const base='https://m083.github.io/moya-cave-data/';
export const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export async function readPublic(path) {
  // Paths are computed locally, never supplied by the remote manifest.
  assert(path==='manifest.json'||/^releases\/[0-9a-f]{16}\/slots\/\d{2}\.cave$/.test(path));
  const response=await fetch(base+path,{redirect:'error',signal:AbortSignal.timeout(45000)});
  if(!response.ok) throw new Error('HTTP '+response.status+' '+path);
  return Buffer.from(await response.arrayBuffer());
}

export function publicationIndex(manifest) {
  assert.equal(manifest.formatVersion,1);
  assert.equal(manifest.dateBasis,'UTC');
  assert.equal(manifest.slotCount,32);
  dayNumber(manifest.dateUtc);
  const records=new Map();
  for(const p of manifest.packages) {
    const path=slotPath(p.releaseId,p.date);
    assert.equal(p.path,path);
    assert(!records.has(path) && /^[0-9a-f]{64}$/.test(p.sha256));
    records.set(path,p);
  }
  return records;
}

export function validatePackage(bytes,info,context) {
  const {release,decode,dailySeed,date}=context;
  const id=release.releaseId;
  assert.equal(info.releaseId,id);
  assert.equal(info.date,date);
  assert.equal(info.path,slotPath(id,date));
  assert.equal(info.bytes,bytes.length);
  assert.equal(info.sha256,digest(bytes));
  assert.equal(info.configHash,release.configHash);
  assert.equal(info.seed,dailySeed(date));
  const decoded=decode(bytes), h=decoded.header;
  assert.equal(h.formatVersion,2);
  assert.equal(h.contentDateJst,date);
  assert.equal(h.configHash,release.configHash);
  assert.equal(h.sourceConfigSha256,release.configSha256);
  assert.equal(h.seed,info.seed);
  const seams=checkSeams(decoded);
  if(seams.mismatchedFaces) throw new Error('Mesh seam mismatch '+date+' '+JSON.stringify(seams));
  if(release.kind==='formuna-patrol') {
    if(!release.patrolFallback && info.patrol?.status==='unavailable' && !h.patrolRoute) return;
    checkRoute(h.patrolRoute,info.patrol,release.patrolFallback,h.biomeLayers.at(-1));
  }
}

// Reuse only the original, verified bytes for this exact release and UTC day.
// A different day in the same slot is never a fallback.
export async function resolveDay(context,index,generate,download=readPublic) {
  const {release,date}=context, id=release.releaseId;
  const path=slotPath(id,date), old=index.get(path);
  if(old?.date===date) {
    try {
      const bytes=await download(path);
      validatePackage(bytes,old,context);
      return {info:old,bytes,reused:true};
    } catch(error) {
      console.warn('::warning::Rebuilding '+id+' '+date+' after previous package failed validation');
      console.error(error.message);
    }
  }
  const result=await generate();
  validatePackage(result.bytes,result.info,context);
  if(old?.date===date) assert.equal(result.info.sha256,old.sha256,'Refusing same-day package replacement');
  return result;
}

export async function checkedDay(context,index,generate,policy,download) {
  try {
    return await resolveDay(context,index,generate,download);
  } catch(error) {
    const {date,release:{releaseId}}=context;
    // Omitting an advertised day would erase the only saved digest on
    // Pages and permit a different package on the following run.
    if(!policy || date===policy.today || index.get(slotPath(releaseId,date))?.date===date) throw error;
    policy.failed.push({releaseId,date});
    console.warn('::warning::Omitted failed package '+releaseId+' '+date);
    console.error(error.message);
    return null;
  }
}

export function coverage(date,ids,packages,ahead=7) {
  const have=new Set(packages.map(p=>p.releaseId+'/'+p.date));
  const missing=[];
  let consecutive=0;
  for(let i=0;i<=ahead;i++) {
    const day=addDays(date,i);
    const absent=ids.filter(id=>!have.has(id+'/'+day));
    if(absent.length) missing.push({date:day,releases:absent});
    else if(!missing.length) consecutive++;
  }
  return {consecutive,missing};
}

export function reportCoverage(title,date,ids,packages,ahead=7) {
  const result=coverage(date,ids,packages,ahead);
  const first=result.missing[0]?.date;
  const summary=title+' UTC '+date+' | consecutive days including today: '+result.consecutive+
    ' | first missing: '+(first??'none');
  console.log((result.consecutive<3?'::warning::':'')+summary);
  if(process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    '### '+summary+'\n'+result.missing.map(m=>'- '+m.date+' '+m.releases.join(', ')).join('\n')+'\n');
  return result;
}
