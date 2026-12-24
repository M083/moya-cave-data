import {readFileSync,writeFileSync,mkdirSync,existsSync,readdirSync,mkdtempSync,rmSync} from 'node:fs';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {availableParallelism,tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {todayUtc,addDays,slotPath,dayNumber} from './calendar.mjs';
import {publicationIndex,readPublic,reportCoverage,checkedDay} from './delivery.mjs';
import {checkSeams} from './seams.mjs';
import {legacyIds,repairFoldedCells,stageFauna} from './legacy-surface.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
const root=dirname(fileURLToPath(import.meta.url));
const runNode=promisify(execFile);
const args=process.argv.slice(2),opts={};
const daily=args.length===1 && args[0]==='--daily';
if(daily) args.pop();
for(let i=0;i<args.length;i+=2) {
  if(!['--date','--out','--past','--ahead'].includes(args[i])||args[i+1]===undefined||opts[args[i]]!==undefined) throw new Error('Invalid options');
  opts[args[i]]=args[i+1];
}
const date=opts['--date']??todayUtc(),past=Number(opts['--past']??2),ahead=Number(opts['--ahead']??7);
dayNumber(date);
if(!Number.isInteger(past)||!Number.isInteger(ahead)||past<0||ahead<0||past+ahead>=32) throw new Error('Window must fit within 32 slots');
const out=resolve(opts['--out']??join(root,'site'));
const releases=JSON.parse(readFileSync(join(root,'releases.json'),'utf8'));
if(!Array.isArray(releases)||!releases.length||new Set(releases).size!==releases.length) throw new Error('Invalid release list');
const manifest={formatVersion:1,dateUtc:date,dateBasis:'UTC',slotCount:32,packages:[]};
let totalBytes=0;
const previous=new Map(), failed=[];
if(daily) {
  if(existsSync(out) && readdirSync(out).length) throw new Error('Daily output must be empty');
  const live=JSON.parse(await readPublic('manifest.json'));
  for(const [path,info] of publicationIndex(live)) previous.set(path,info);
  reportCoverage('Published',date,releases,live.packages,ahead);
}
const dates=Array.from({length:past+ahead+1},(_,i)=>addDays(date,i-past));
if(daily) dates.sort((a,b)=>Number(a<date)-Number(b<date));

async function buildPatrolDay(base, raw, decode, patrolFallback,legacy) {
  const {predictPatrolVents}=await import(pathToFileURL(join(base,'generator/patrol-vents.mjs')));
  const {addPatrolRoute}=await import(pathToFileURL(join(base,'generator/patrol-package.mjs')));
  const terrain=decode(raw);
  const temp=mkdtempSync(join(tmpdir(),'moya-patrol-'));
  try {
    const configPath=join(base,'terrain-config.json'), generator=join(base,'generator');
    const rawPath=join(temp,'terrain.cave'), finalPath=join(temp,'placements.cave');
    const ventsPath=join(temp,'vents.json'), planPath=join(temp,'route.json');
    writeFileSync(rawPath,raw);
    writeFileSync(ventsPath,JSON.stringify({points:predictPatrolVents(terrain,.4)}));
    const faunaScript=legacy ? stageFauna(generator,temp) : join(generator,'fauna-study.mjs');
    const fauna=runNode(process.execPath,[faunaScript,rawPath,configPath,join(generator,'fauna-profiles.json'),finalPath]);
    const planner=mode=>runNode(process.execPath,[join(generator,'patrol-study.mjs'),rawPath,configPath,ventsPath,planPath,'3.62',mode]);
    const noRoute=error=>/No broadly connected route|No smooth patrol loop|No patrol spline/.test(error.stderr??'');
    const route=planner('daily-plan').catch(error=>{
      if(!patrolFallback || !noRoute(error)) throw error;
      console.log(`Retrying patrol search for ${terrain.header.contentDateJst}`);
      return planner('daily-retry');
    });
    const [faunaResult,routeResult]=await Promise.allSettled([fauna,route]);
    if(faunaResult.status==='rejected') throw faunaResult.reason;
    const packed=readFileSync(finalPath);
    if(routeResult.status==='rejected') {
      if(!noRoute(routeResult.reason)) throw routeResult.reason;
      console.warn(`No safe patrol route for ${terrain.header.contentDateJst}; publishing the cave without it.`);
      return {bytes:packed,patrol:{status:'unavailable'}};
    }
    const plan=JSON.parse(readFileSync(planPath,'utf8'));
    return {bytes:addPatrolRoute(packed,plan),patrol:{status:'ready',points:plan.points.length,approaches:plan.approaches.length,
      ...(plan.searchTier ? {searchTier:plan.searchTier} : {})}};
  } finally { rmSync(temp,{recursive:true,force:true}); }
}

for(const id of releases) {
  if(!/^[0-9a-f]{16}$/.test(id)) throw new Error('Invalid release ID');
  const base=join(root,'releases',id),release=JSON.parse(readFileSync(join(base,'release.json'),'utf8'));
  const files=['core.mjs','placements.mjs','package.mjs','marching-table.json'];
  const hasPatrol=release.kind==='formuna-patrol';
  if(hasPatrol) files.push('fauna-study.mjs','patrol-study.mjs','patrol-vents.mjs','patrol-package.mjs','fauna-profiles.json');
  if(hasPatrol && release.files?.includes('seams.mjs')) files.push('seams.mjs');
  const fingerprint=hash(Buffer.concat(files.flatMap(name=>[Buffer.from(name+'\0'),readFileSync(join(base,'generator',name))])));
  const config=readFileSync(join(base,'terrain-config.json')),envelope=JSON.parse(config);
  if(release.releaseId!==id||release.generatorFingerprint!==fingerprint||release.configSha256!==hash(config)||release.configHash!==envelope.configHash||hash(hash(config)+'|'+fingerprint).slice(0,16)!==id) throw new Error('Modified immutable release '+id);
  const {generate,dailySeed}=await import(pathToFileURL(join(base,'generator/core.mjs')));
  const {optimize}=await import(pathToFileURL(join(base,'generator/placements.mjs')));
  const {decode}=await import(pathToFileURL(join(base,'generator/package.mjs')));
  async function generateDay(contentDate) {
    const relative=slotPath(id,contentDate);
    const generated=generate(envelope,{date:contentDate,sourceHash:hash(config)});
    const legacy=legacyIds.has(id);
    let raw=generated.bytes;
    if(legacy && checkSeams(decode(raw)).mismatchedFaces) {
      raw=repairFoldedCells(raw,decode);
      if(checkSeams(decode(raw)).mismatchedFaces) throw new Error('Unresolved terrain mismatch '+contentDate);
    }
    const optimized=hasPatrol ? await buildPatrolDay(base,raw,decode,release.patrolFallback===true,legacy) : optimize(raw,envelope);
    const decoded=decode(optimized.bytes);
    const info={releaseId:id,configHash:envelope.configHash,date:contentDate,seed:decoded.header.seed,path:relative,bytes:optimized.bytes.length,sha256:hash(optimized.bytes),
      ...(hasPatrol ? {patrol:optimized.patrol} : {})};
    return {info,bytes:optimized.bytes};
  }
  async function buildDay(contentDate) {
    const context={release,decode,dailySeed,date:contentDate};
    const entry=await checkedDay(context,previous,()=>generateDay(contentDate),daily?{today:date,failed}:null);
    if(!entry) return null;
    const {bytes,info}=entry, dest=join(out,info.path);
    if(existsSync(dest)) {
      const existing=readFileSync(dest);
      if(decode(existing).header.contentDateJst===contentDate&&!existing.equals(bytes))
        throw new Error('Refusing same-day package replacement');
    }
    totalBytes+=bytes.length;
    if(totalBytes>900000000) throw new Error('Publishing exceeds 900 MB budget; retire old releases explicitly');
    mkdirSync(dirname(dest),{recursive:true});
    writeFileSync(dest,bytes);
    console.log(entry.reused?'Reused '+info.path+' '+info.date:JSON.stringify(info));
    return info;
  }
  const parallel=hasPatrol ? Math.min(3,availableParallelism()) : 1;
  for(let i=0;i<dates.length;i+=parallel) {
    const records=await Promise.all(dates.slice(i,i+parallel).map(buildDay));
    manifest.packages.push(...records.filter(Boolean));
  }
}
if(daily) {
  const status=reportCoverage('Candidate',date,releases,manifest.packages,ahead);
  if(!status.consecutive || todayUtc()!==date) throw new Error('Current UTC day missing or changed during build');
  writeFileSync(join(out,'status.json'),JSON.stringify({dateUtc:date,...status,failed},null,2)+'\n');
}
const previews=join(root,'previews');
if(existsSync(previews)) {
  const previewOutput=join(out,'previews');
  mkdirSync(previewOutput,{recursive:true});
  for(const name of readdirSync(previews)) {
    if(!/^[a-z0-9-]+\.cave$/.test(name)) throw new Error('Unexpected preview file '+name);
    const bytes=readFileSync(join(previews,name));
    if(bytes.length>100000000 || (totalBytes+=bytes.length)>900000000)
      throw new Error('Preview packages exceed the publishing budget');
    writeFileSync(join(previewOutput,name),bytes);
    console.log(JSON.stringify({preview:'previews/'+name,bytes:bytes.length,sha256:hash(bytes)}));
  }
}
writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
writeFileSync(join(out,'.nojekyll'),'');
writeFileSync(join(out,'index.html'),`<!doctype html><meta charset="utf-8"><title>Daily cave data</title><h1>Daily cave data</h1><p>Prepared for ${date} UTC. ${manifest.packages.length} packages.</p><p><a href="manifest.json">Package manifest</a></p>`);
console.log(JSON.stringify({site:out,packages:manifest.packages.length,totalBytes}));
