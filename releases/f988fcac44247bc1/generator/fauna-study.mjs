import {readFileSync,writeFileSync} from 'node:fs';
import {check,densityFunction,randomStream,validateConfig} from './core.mjs';
import {decode} from './package.mjs';
import {checkSeams} from './seams.mjs';
import {optimize} from './placements.mjs';

const [rawPath, configPath, profilePath, outputPath] = process.argv.slice(2);
const raw = readFileSync(rawPath);
const envelope = JSON.parse(readFileSync(configPath,'utf8'));
const profiles = JSON.parse(readFileSync(profilePath,'utf8')).profiles;
const c = validateConfig(envelope);
const {header} = decode(raw);
const field = densityFunction(c,header.seed,header.biomeLayers);
const byRule = new Map(profiles.map(profile => [profile.ruleId,profile]));
function fits(position,profile) {
  const [x,y,z] = position;
  // Reserve the entire motion volume for any generated yaw. The extra margin
  // also accounts for the difference between the density field and baked mesh.
  const margin = profile.corridorOf ? 0.85 : 1.5;
  const radius = Math.max(profile.motionRadius.x,profile.motionRadius.z) + profile.bodyRadius + margin;
  const height = profile.motionRadius.y + profile.bodyRadius + margin;
  for (const dy of [-height,0,height]) {
    if (field.sample(x,y+dy,z) >= c.isoLevel) return false;
    for (let i=0;i<8;i++) {
      const angle = i*Math.PI/4;
      if (field.sample(x+Math.cos(angle)*radius,y+dy,z+Math.sin(angle)*radius) >= c.isoLevel) return false;
    }
  }
  return true;
}

function corridorPlacement([x,y,z], profile) {
  const solid = (dx,dy,dz) => field.sample(x+dx,y+dy,z+dz) >= c.isoLevel;
  let blocked = 0;
  for (let i=0;i<8;i++) {
    const angle = i*Math.PI/4;
    if (solid(4.5*Math.sin(angle),0,4.5*Math.cos(angle))) blocked++;
  }
  if (blocked<3) return false;
  if (!profile.corridorSwim) return fits([x,y,z],profile);
  const padding = profile.bodyRadius + 0.85;
  const halfWidth = profile.motionRadius.x + padding;
  const halfLength = profile.motionRadius.z + padding;
  const height = profile.motionRadius.y + padding;
  for (let i=0;i<8;i++) {
    const yaw = i*Math.PI/8;
    const sin = Math.sin(yaw), cos = Math.cos(yaw);
    let clear = true;
    for (const dy of [-height,0,height]) for (const along of [-halfLength,0,halfLength])
      for (const across of [-halfWidth,0,halfWidth])
        if (solid(along*sin+across*cos,dy,along*cos-across*sin)) clear=false;
    if (clear) return yaw;
  }
  return false;
}

const near = ([x,y,z],positions,distance) =>
  positions.some(p => Math.hypot(x-p[0],y-p[1],z-p[2]) < distance);
const surfaceDecorations = [];
const surfaceCandidates = [];
const acceptedSurfaces = new Set();
const groups = [];
const acceptedGroups = new Set();
const counts = new Map();
const key = (ruleId,position) => `${ruleId}:${position.join(',')}`;
const depthOf = position => c.origin.y-position[1];
const bandOf = position => Math.floor(depthOf(position)/100)*100;
const quotaKey = (profile, position) => `${profile.name}:${bandOf(position)}`;
const atQuota = (profile, position) =>
  (counts.get(quotaKey(profile,position))??0) >= profile.maxPerDepthBand;
function addToBand(profile, position) {
  const quota = quotaKey(profile,position);
  counts.set(quota,(counts.get(quota)??0)+1);
}

// Give groups first choice of open rooms. Single animals can use narrower spaces.
optimize(raw,envelope,(rule,position,normal) => {
  const profile = byRule.get(rule.id);
  if (!profile) return true;
  if (profile.surfaceDecoration) {
    if (normal[1] < -0.35) return false;
    for (const distance of [0.55,1.35]) {
      const point = position.map((value,index) => value+normal[index]*distance);
      if (field.sample(...point) >= c.isoLevel) return false;
    }
    const placementKey = key(rule.id,position);
    const rank = randomStream(header.seed,`surface-coverage:${placementKey}`)();
    surfaceCandidates.push({profile,position,placementKey,rank});
    return false;
  }
  if (!profile.group || atQuota(profile,position) ||
      near(position,groups,12) || !fits(position,profile)) return false;
  groups.push(position);
  acceptedGroups.add(key(rule.id,position));
  addToBand(profile,position);
  return true;
});
// Rank attachment sites across the whole band before applying the quota.
for (const {profile,position,placementKey} of surfaceCandidates.sort((a,b) => a.rank-b.rank)) {
  if (atQuota(profile,position) || near(position,surfaceDecorations,6)) continue;
  surfaceDecorations.push(position);
  acceptedSurfaces.add(placementKey);
  addToBand(profile,position);
}

const singles = [];
const corridor = new Map();
optimize(raw,envelope,(rule,position) => {
  const profile = byRule.get(rule.id);
  if (!profile) return true;
  if (!profile.corridorOf || atQuota(profile,position) || near(position,singles,5) ||
      near(position,groups,7)) return false;
  const setting = corridorPlacement(position,profile);
  if (setting === false) return false;
  singles.push(position);
  corridor.set(key(rule.id,position),setting);
  addToBand(profile,position);
  // Reserve part of the shared single-species quota for these corridor placements.
  addToBand({name:profile.corridorOf},position);
  return setting;
});

const result = optimize(raw,envelope,(rule,position) => {
  const profile = byRule.get(rule.id);
  if (!profile) return true;
  if (profile.surfaceDecoration) return acceptedSurfaces.has(key(rule.id,position));
  if (profile.group) return acceptedGroups.has(key(rule.id,position));
  if (profile.corridorOf) return corridor.get(key(rule.id,position)) ?? false;
  if (atQuota(profile,position) || near(position,singles,5) ||
      near(position,groups,9) || !fits(position,profile)) return false;
  singles.push(position);
  addToBand(profile,position);
  return true;
});

const packaged = decode(result.bytes);
const seams = checkSeams(packaged);
check(seams.mismatchedFaces===0,`seam mismatch for ${header.contentDateJst}: ${JSON.stringify(seams.examples)}`);
const verified = Object.fromEntries(profiles.map(p => [p.name,0]));
const faunaByDepth = {};
for (const chunk of packaged.header.chunks) for (let i=0;i<chunk.candidateCount;i++) {
  const record = chunk.candidateByteOffset+i*64;
  const rule = packaged.header.spawnRules[packaged.payload.readInt32LE(record+8)];
  const profile = rule && byRule.get(rule.id);
  if (!profile) continue;
  check(packaged.payload.readUInt32LE(record+12)===0,'unexpected fauna cluster');
  verified[profile.name]++;
  const y = chunk.worldPosition.y + packaged.payload.readFloatLE(record+20);
  const band = bandOf([0,y,0]);
  const totals = faunaByDepth[band] ??= {};
  totals[profile.name] = (totals[profile.name]??0)+1;
}
check(profiles.filter(p=>!p.corridorOf).every(p => verified[p.name]>0),'missing fauna placement: '+JSON.stringify(verified));
let spongeDensityTarget;
if (surfaceDecorations.length) {
  const {payload} = decode(raw);
  for (const chunk of header.chunks) for (let i=0;i<chunk.candidateCount;i++) {
    const record = chunk.candidateByteOffset+i*40;
    if (!(payload.readUInt32LE(record+4)&2)) continue;
    const [x,y,z] = ['x','y','z'].map((axis,k)=>chunk.worldPosition[axis]+payload.readFloatLE(record+12+k*4));
    if (depthOf([x,y,z])<224 || depthOf([x,y,z])>576) continue;
    const count = surfaceDecorations.filter(p=>Math.abs(p[0]-x)<=24 && Math.abs(p[1]-y)<=24 && Math.abs(p[2]-z)<=24).length;
    if (count <= (spongeDensityTarget?.count ?? 0)) continue;
    const probes = [[0,-2.5,0],[3,0,0],[-3,0,0],[0,0,3],[0,0,-3]];
    if (probes.some(([dx,dy,dz])=>field.sample(x+dx,y+dy,z+dz)>=c.isoLevel)) continue;
    spongeDensityTarget = {position:{x,y,z},count};
  }
}
writeFileSync(outputPath,result.bytes);
writeFileSync(outputPath+'.report.json',JSON.stringify({...result.stats,fauna:verified,faunaByDepth,spongeDensityTarget},null,2)+'\n');
