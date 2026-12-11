import {readFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {decode,checkSeams} from './package.mjs';
import {hash,check,randomStream,validateConfig,createNoise,densityFunction} from './core.mjs';

const clamp=x=>Math.max(0,Math.min(1,x));
function rotation(n,angle,align) {
  let q=[0,0,0,1];
  if(align) {
    q=n[1]<-.999999?[1,0,0,0]:[n[2],0,-n[0],1+n[1]];
    const len=Math.hypot(...q); q=q.map(v=>v/len);
  }
  const s=Math.sin(angle/2),c=Math.cos(angle/2),[x,y,z,w]=q;
  return [x*c-z*s,y*c+w*s,z*c+x*s,w*c-y*s];
}

// Pair a walkable triangle with the steep triangle below its exposed lip.
// World-space keys also join edges split across chunk boundaries.
function findCliffLips(h,payload,biomeMap,ruleMap) {
  const lips=new Map(), tops=new Map();
  if(!h.spawnRules.some(r=>r.placementType===5)) return lips;
  const dot=(a,b)=>a.reduce((v,x,i)=>v+x*b[i],0);
  const sub=(a,b)=>a.map((x,i)=>x-b[i]);
  const key=p=>p.map(x=>Math.round(x*10000)).join(',');
  for(const topPass of [true,false]) for(const ch of h.chunks) {
    const origin=['x','y','z'].map(k=>ch.worldPosition[k]);
    let vertex=ch.vertexByteOffset;
    for(let j=0;j<ch.candidateCount;j++) {
      const p=ch.candidateByteOffset+j*40;
      if(!(payload.readUInt32LE(p+4)&1)) continue;
      const offset=vertex; vertex+=36;
      const n=[0,1,2].map(i=>payload.readFloatLE(p+24+i*4));
      if(topPass ? n[1]<.65 : Math.abs(n[1])>.47) continue;
      const biome=h.biomeLayers[payload.readUInt32LE(p+8)].biomeId;
      const rules=biomeMap.get(biome).ruleIds.filter(id=>ruleMap.get(id).r.placementType===5);
      if(!rules.length) continue;
      const v=[0,1,2].map(t=>origin.map((x,i)=>x+payload.readFloatLE(offset+t*12+i*4)));
      for(let e=0;e<3;e++) {
        const a=v[e],b=v[(e+1)%3],other=v[(e+2)%3],d=sub(b,a),len=Math.hypot(...d);
        if(len<.9 || Math.abs(d[1])>len*.45) continue;
        const k=[key(a),key(b)].sort().join('|');
        if(topPass) {tops.set(k,{other,biome});continue;}
        const top=tops.get(k);
        if(!top || top.biome!==biome || dot(sub(top.other,a),n)>=-.025) continue;
        const mid=a.map((x,i)=>(x+b[i])*.5);
        if(other[1]>=mid[1]-.05) continue;
        tops.delete(k);
        const yaw=Math.atan2(n[0],n[2]), pitch=-Math.asin(Math.max(-1,Math.min(1,n[1])));
        const right=[Math.cos(yaw),0,-Math.sin(yaw)];
        const edge=d.map(x=>x/len*(dot(d,right)<0?-1:1));
        const roll=Math.asin(edge[1]/Math.cos(pitch));
        // Yaw, then pitch the blades onto the wall, then roll their roots along the edge.
        const [cy,cp,cr]=[yaw,pitch,roll].map(x=>Math.cos(x/2)),[sy,sp,sr]=[yaw,pitch,roll].map(x=>Math.sin(x/2));
        const q=[cy*sp*cr+sy*cp*sr,sy*cp*cr-cy*sp*sr,cy*cp*sr-sy*sp*cr,cy*cp*cr+sy*sp*sr];
        if(!lips.has(ch.id)) lips.set(ch.id,[]);
        lips.get(ch.id).push({id:payload.readUInt32LE(p),member:e,p:sub(mid,origin),q,len,rules});
      }
    }
  }
  return lips;
}

// Stateless draws per candidate/rule isolate additions from other rules' random streams.
export function optimize(bytes,envelope,acceptPlacement) {
  const c=validateConfig(envelope),{header:old,payload}=decode(bytes);
  check(old.formatVersion===1&&old.configHash===envelope.configHash,'expected matching v1 input');
  const h=structuredClone(old), prefabs=[...new Set(c.rules.flatMap(r=>r.prefabIds))].sort();
  const rules=[...c.rules].sort((a,b)=>a.id.localeCompare(b.id,'en'));
  const ruleMap=new Map(rules.map((r,i)=>[r.id,{r,i}])), biomeMap=new Map(c.biomes.map(b=>[b.id,b]));
  const lips=findCliffLips(h,payload,biomeMap,ruleMap);
  const groves=rules.some(r=>r.placementType===4);
  const groveNoise=groves && createNoise(h.seed);
  const terrain=groves && densityFunction(c,h.seed,h.biomeLayers);
  const buffers=[]; let offset=0,count=0,objects=0,oxygen=0,cappedChunks=0;
  for(const ch of h.chunks) {
    const mesh=payload.subarray(ch.vertexByteOffset,ch.vertexByteOffset+ch.vertexCount*12), records=[];
    let spawned=0,capped=false;
    for(let i=0;i<ch.candidateCount;i++) {
      const p=ch.candidateByteOffset+i*40,id=payload.readUInt32LE(p),flags=payload.readUInt32LE(p+4),layer=payload.readUInt32LE(p+8);
      const pos=[0,1,2].map(k=>payload.readFloatLE(p+12+k*4)), n=[0,1,2].map(k=>payload.readFloatLE(p+24+k*4));
      const world=pos.map((v,k)=>v+ch.worldPosition[['x','y','z'][k]]);
      const biome=biomeMap.get(h.biomeLayers[layer].biomeId);
      const dist=clamp(Math.hypot(world[0]-c.origin.x,world[2]-c.origin.z)/88);
      const depth=1-clamp((world[1]-(c.origin.y-c.chunksY*c.chunkPhysicalSize))/(c.chunksY*c.chunkPhysicalSize));
      // Keep the existing fixed oxygen probability during this performance comparison.
      if(flags&8) {
        const rng=randomStream(h.seed,`oxygen:${ch.id}:${id}`);
        if(rng()<.1) {
          records.push({prefab:-1,id,rule:-1,member:0,p:pos.map(v=>v+rng()*c.chunkPhysicalSize/c.resolution),q:[0,0,0,1],scale:1}); oxygen++;
        }
      }
      // Existing FinalizeMesh does not instantiate decoration on empty chunks.
      if(!ch.vertexCount) continue;
      for(const ruleId of [...biome.ruleIds].sort()) {
        const {r,i:rule}=ruleMap.get(ruleId);
        if(r.placementType===5) continue; // Edge rules run after the point placements.
        const shelf=r.placementType===3;
        if(shelf && Math.abs(n[1])>.55) continue;
        if(!(flags&[1,2,4,1,4][r.placementType])||dist<r.minCenterDistRatio||dist>r.maxCenterDistRatio||depth<r.minDepthRatio||depth>r.maxDepthRatio) continue;
        const rng=randomStream(h.seed,`placement:${ch.id}:${id}:${r.id}`);
        if(rng()>=r.baseChance) continue;
        let groveScale;
        if(r.placementType===4) {
          const [x,y,z]=world;
          const cover=clamp((groveNoise((x+y*.39)/17,z/17)-.28)/.30);
          if(rng()>.22+.78*cover) continue;
          const young=rng()<.40;
          const fraction=young?rng()*.43:.73+rng()*.27;
          groveScale=r.minScale+fraction*(r.maxScale-r.minScale);
          const height=9.7*groveScale;
          if([.3,.6,1].some(t=>terrain.sample(x,y+height*t,z)>=c.isoLevel)) continue;
        }
        const prefab=prefabs.indexOf(r.prefabIds[Math.floor(rng()*r.prefabIds.length)]);
        // A finite angle opts in to an explicit yaw. True keeps the seeded yaw.
        const placement = acceptPlacement ? acceptPlacement(r,world,n) : true;
        if(placement !== true && !Number.isFinite(placement)) continue;
        const members=r.isCluster?r.minClusterSize+Math.floor(rng()*(r.maxClusterSize-r.minClusterSize+1)):1;
        for(let member=0;member<members;member++) {
          if(spawned>=150) { capped=true; break; }
          let local=[...pos];
          if(r.isCluster&&member>0) {
            let v; do { v=[rng()*2-1,rng()*2-1,rng()*2-1]; } while(Math.hypot(...v)>1);
            if(r.placementType!==1) { const dot=v.reduce((sum,a,k)=>sum+a*n[k],0); v=v.map((a,k)=>a-dot*n[k]); }
            local=local.map((a,k)=>a+v[k]*r.clusterRadius);
          }
          const variation=rng()*r.randomRotationVariation*Math.PI/180;
            const yaw=typeof placement==='number' ? placement :
              shelf ? Math.atan2(n[0],n[2])+variation-r.randomRotationVariation*Math.PI/360 : variation;
          records.push({prefab,id,rule,member,p:local,q:rotation(n,yaw,!shelf&&r.alignToNormal&&r.placementType!==1),scale:groveScale??(r.minScale+rng()*(r.maxScale-r.minScale))});
          spawned++; objects++;
        }
      }
    }
    for(const lip of lips.get(ch.id)??[]) for(const ruleId of lip.rules) {
      const {r,i:rule}=ruleMap.get(ruleId);
      const {x,y,z}=ch.worldPosition;
      const radius=clamp(Math.hypot(x+lip.p[0]-c.origin.x,z+lip.p[2]-c.origin.z)/88);
      const depth=clamp((c.origin.y-y-lip.p[1])/(c.chunksY*c.chunkPhysicalSize));
      if(radius<r.minCenterDistRatio || radius>r.maxCenterDistRatio || depth<r.minDepthRatio || depth>r.maxDepthRatio) continue;
      const rng=randomStream(h.seed,`lip:${ch.id}:${lip.id}:${lip.member}:${ruleId}`);
      if(rng()>=r.baseChance || spawned>=150) continue;
      const scale=Math.min(lip.len/1.25,r.minScale+rng()*(r.maxScale-r.minScale));
      const prefab=prefabs.indexOf(r.prefabIds[Math.floor(rng()*r.prefabIds.length)]);
      records.push({prefab,id:lip.id,member:lip.member,rule,p:lip.p,q:lip.q,scale});
      spawned++; objects++;
    }
    if(capped) cappedChunks++;
    const data=Buffer.alloc(records.length*64);
    records.forEach((r,i)=>{
      const p=i*64;data.writeInt32LE(r.prefab,p);data.writeUInt32LE(r.id,p+4);data.writeInt32LE(r.rule,p+8);data.writeUInt32LE(r.member,p+12);
      [...r.p,...r.q,r.scale].forEach((v,k)=>data.writeFloatLE(v,p+16+k*4));
      const identity=['moya-placement-id-1',h.generatorVersion,ch.id,r.id,r.rule<0?'oxygen':rules[r.rule].id,r.member].join('|');
      Buffer.from(hash(identity).slice(0,32),'hex').copy(data,p+48);
    });
    ch.vertexByteOffset=offset; ch.candidateByteOffset=offset+mesh.length; ch.candidateCount=records.length;
    buffers.push(mesh,data); offset+=mesh.length+data.length; count+=records.length;
  }
  const resultPayload=Buffer.concat(buffers);
  Object.assign(h,{formatVersion:2,candidateRecordBytes:64,candidateCount:count,placementVersion:'moya-placement-2',collectionEpoch:`daily-1:${h.contentDateJst}:${h.generatorVersion}:${h.seed}`,prefabIds:prefabs,spawnRules:rules,candidatePolicy:'final-placement-records;per-candidate-rule-rng;cap150;oxygen-fixed-0.1',sourcePackageId:old.packageId,payloadByteLength:resultPayload.length,payloadSha256:hash(resultPayload)});
  delete h.packageId; h.packageId=hash(JSON.stringify(h));
  const json=Buffer.from(JSON.stringify(h)),prefix=Buffer.alloc(Math.ceil((12+json.length)/4)*4);
  prefix.write('MOYACAV2');prefix.writeUInt32LE(json.length,8);json.copy(prefix,12);
  const result=Buffer.concat([prefix,resultPayload]);
  return {bytes:result,stats:{bytes:result.length,placements:count,objects,oxygen,cappedChunks,sha256:hash(result)}};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  const result=optimize(readFileSync(process.argv[2]),JSON.parse(readFileSync(process.argv[3],'utf8')));
  check(checkSeams(decode(result.bytes)).mismatchedFaces===0,'seam mismatch');
  writeFileSync(process.argv[4],result.bytes);
  writeFileSync(process.argv[4]+'.report.json',JSON.stringify(result.stats,null,2)+'\n');
  console.log(JSON.stringify(result.stats,null,2));
}
