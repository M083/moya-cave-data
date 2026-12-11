import {readFileSync, writeFileSync} from 'node:fs';
import {check, densityFunction, validateConfig} from './core.mjs';
import {decode} from './package.mjs';

const [terrainPath, configPath, ventsPath, outputPath, radius = '3.62', outputMode] = process.argv.slice(2);
const retry = outputMode === 'daily-retry';
const daily = outputMode === 'daily-plan' || retry;
const c = validateConfig(JSON.parse(readFileSync(configPath, 'utf8')));
const {header, payload} = decode(readFileSync(terrainPath));
const deep = header.biomeLayers.at(-1);
const {sample} = densityFunction(c, header.seed, header.biomeLayers);
const {points: vents} = JSON.parse(readFileSync(ventsPath, 'utf8'));
const horizontalStep = 4.2, verticalStep = 2.2, width = 41;
const levels = Math.floor((deep.startDepth-deep.endDepth-30)/verticalStep)+1, stride = width * levels;
const min = [-83.6, deep.endDepth+24, -83.6];
const N = width * stride;
const xyz = index => [index % width, Math.floor(index / width) % levels, Math.floor(index / stride)]
  .map((axis,i) => min[i]+axis*(i===1?verticalStep:horizontalStep));
const add = (a,b,t=1) => a.map((v,i)=>v+b[i]*t);
const sub = (a,b) => a.map((v,i)=>v-b[i]);
const dot = (a,b) => a.reduce((sum,v,i)=>sum+v*b[i],0);
const len = v => Math.hypot(...v);
const unit = v => v.map(x=>x/Math.max(.001,len(v)));
const horizontal = v => unit([v[0],0,v[2]]);
const lerp = (a,b,t) => add(a,sub(b,a),t);
const point = p => ({x:p[0],y:p[1],z:p[2]});
const yaw = (a,b) => Math.acos(Math.max(-1,Math.min(1,dot(horizontal(a),horizontal(b)))))*180/Math.PI;
const pitch = v => Math.atan2(v[1],Math.hypot(v[0],v[2]))*180/Math.PI;

// Index baked triangles by 6 m cells so the planner tests the actual collision surface.
const cell = 6, meshRadius = Number(radius);
check(Number.isFinite(meshRadius) && meshRadius > 0, 'Invalid patrol clearance radius');
const buckets = new Map();
const key = (x,y,z) => ((x+32)*256+(y+200))*80+z+36;
for (const chunk of header.chunks) {
  const o=Object.values(chunk.worldPosition);
  if (o[1]>deep.startDepth+8) continue;
  for (let v=0;v<chunk.vertexCount;v+=3) {
    const triangle=Array.from({length:3},(_,j)=>o.map((p,i)=>p+payload.readFloatLE(chunk.vertexByteOffset+(v+j)*12+i*4)));
    const [a,b,q]=triangle, e=sub(b,a), f=sub(q,a);
    const terms=[dot(e,e),dot(f,f),dot(e,f)];
    const low=o.map((_,i)=>Math.floor((Math.min(a[i],b[i],q[i])-meshRadius)/cell));
    const high=o.map((_,i)=>Math.floor((Math.max(a[i],b[i],q[i])+meshRadius)/cell));
    const face={a,e,f,terms};
    for (let x=low[0];x<=high[0];x++) for (let y=low[1];y<=high[1];y++) for (let z=low[2];z<=high[2];z++) {
      const k=key(x,y,z);
      if (!buckets.has(k)) buckets.set(k,[]);
      buckets.get(k).push(face);
    }
  }
}

function hits(p,radius) {
  const r2=radius*radius;
  for (const {a,e,f,terms:[ee,ff,ef]} of buckets.get(key(...p.map(x=>Math.floor(x/cell)))) ?? []) {
    const d=sub(p,a), de=dot(d,e), df=dot(d,f), det=ee*ff-ef*ef;
    const s=(de*ff-df*ef)/det, t=(df*ee-de*ef)/det;
    if (det>0 && s>=0 && t>=0 && s+t<=1) {
      const delta=sub(d,add(e.map(x=>x*s),f,t));
      if (dot(delta,delta)<r2) return true;
    } else {
      const edgeDistance=(offset,edge,denom)=>{
        const u=denom>0 ? Math.max(0,Math.min(1,dot(offset,edge)/denom)) : 0;
        const delta=add(offset,edge,-u);
        return dot(delta,delta);
      };
      if (edgeDistance(d,e,ee)<r2 || edgeDistance(d,f,ff)<r2 || edgeDistance(sub(d,e),sub(f,e),ee+ff-2*ef)<r2) return true;
    }
  }
  return false;
}

function clear(p) {
  return sample(...p)<c.isoLevel && !hits(p,meshRadius) && !hits(add(p,[0,3.45,0]),.68);
}
function line(a,b,limit=1.4) {
  const count=Math.ceil(len(sub(b,a))/limit);
  for(let i=1;i<count;i++) if(!clear(lerp(a,b,i/count))) return false;
  return true;
}
function openVent(p,v) {
  const count=Math.ceil(len(sub(v,p))/.65);
  for(let i=0;i<count;i++) if(sample(...lerp(p,v,i/count))>=c.isoLevel-.04) return false;
  return true;
}

const grid=new Uint8Array(N), points=new Array(N), edges=new Array(N);
for (let i=0;i<N;i++) {
  const p=xyz(i);
  if (p[1]>deep.startDepth-10 || sample(...p)>=c.isoLevel-.15 || !clear(p)) continue;
  points[i]=p;
  grid[i]=1;
}
const steps=[];
for(let y=-1;y<=1;y++) for(let x=-1;x<=1;x++) for(let z=-1;z<=1;z++) {
  if (x!==0 || z!==0) steps.push([x,y,z]);
}
function neighbors(index) {
  if (edges[index]) return edges[index];
  const result=[];
  for (const [dx,dy,dz] of steps) {
    const x=index%width+dx, y=Math.floor(index/width)%levels+dy, z=Math.floor(index/stride)+dz;
    if (x<0||x>=width||y<0||y>=levels||z<0||z>=width) continue;
    const next=x+y*width+z*stride;
    if (grid[next] && line(points[index],points[next],2.15)) result.push(next);
  }
  edges[index]=result;
  return result;
}

const labels=new Int32Array(N).fill(-1), visited=[];
let main=[];
for(let index=0;index<N;index++) {
  if(!grid[index] || labels[index]>=0)continue;
  visited.length=0;
  visited.push(index);
  labels[index]=index;
  let low=points[index][1],high=low;
  for(let i=0;i<visited.length;i++) {
    const node=visited[i];
    low=Math.min(low,points[node][1]); high=Math.max(high,points[node][1]);
    for(const neighbor of neighbors(node)) if(labels[neighbor]<0) { labels[neighbor]=index; visited.push(neighbor); }
  }
  if(!main.length || high-low>main[0]) main=[high-low,index,low,high];
}
console.log(`PATROL_GRAPH continuousDepth=${main[0]?.toFixed(1)}m top=${-main[3]} bottom=${-main[2]}`);
check(main.length && (retry || main[0]>=325),'No broadly connected route for patrol');
const mainNodes=points.map((p,i)=>p && labels[i]===main[1] ? i : -1).filter(i=>i>=0);

const mainTop=-main[3], mainBottom=-main[2];

class Heap {
  items=[];
  push(id,value) {
    let i=this.items.length;
    this.items.push([id,value]);
    while(i>0){const p=(i-1)>>1;if(this.items[p][1]<=value)break;this.items[i]=this.items[p];i=p;}
    this.items[i]=[id,value];
  }
  pop() {
    const head=this.items[0], tail=this.items.pop();
    if(!this.items.length)return head;
    let i=0;
    while(i*2+1<this.items.length){let k=i*2+1;if(k+1<this.items.length&&this.items[k+1][1]<this.items[k][1])k++;
      if(this.items[k][1]>=tail[1])break;this.items[i]=this.items[k];i=k;}
    this.items[i]=tail;
    return head;
  }
}

const costs=new Float64Array(N), parents=new Int32Array(N), stamps=new Int32Array(N);
let revision=0;
function search(start,goals,avoid,lastDirection) {
  if (!goals.size) return [];
  revision++;
  const goalPoints=[...goals].map(i=>points[i]);
  const low=goalPoints[0].map((_,i)=>Math.min(...goalPoints.map(p=>p[i])));
  const high=goalPoints[0].map((_,i)=>Math.max(...goalPoints.map(p=>p[i])));
  const heuristic=([x,y,z])=>1.22*Math.hypot(Math.max(low[0]-x,x-high[0],0),
    1.4*Math.max(low[1]-y,y-high[1],0),Math.max(low[2]-z,z-high[2],0));
  const pool=new Heap();
  pool.push(start,heuristic(points[start]));costs[start]=0;stamps[start]=revision;parents[start]=-1;
  while(pool.items.length) {
    const [node,score]=pool.pop();
    const cost=costs[node];
    if(score>cost+heuristic(points[node])+.00001)continue;
    if(goals.has(node)) {
      const path=[];
      for(let found=node;found>=0;found=parents[found])path.push(found);
      return path.reverse();
    }
    const former=parents[node]>=0 ? horizontal(sub(points[node],points[parents[node]])) : lastDirection && horizontal(lastDirection);
    for(const next of neighbors(node)) {
      const v=sub(points[next],points[node]), direction=unit(v);
      const yaw=former ? dot(horizontal(former),horizontal(direction)) : 1;
      const turn=1-yaw;
      const weight=len(v)*(1+Math.abs(direction[1])*.92)+(avoid.has(next)?9:0)+turn*9;
      if(stamps[next]===revision&&cost+weight>=costs[next])continue;
      stamps[next]=revision;costs[next]=cost+weight;parents[next]=node;pool.push(next,costs[next]+heuristic(points[next]));
    }
  }
  return [];
}

function shortcut(path,anchors) {
  const output=[points[path[0]]];
  for(let i=0;i<path.length-1;) {
    const current=points[path[i]];
    let next=i+1;
    for(let j=i+1;j<Math.min(path.length,i+11);j++) {
      const v=sub(points[path[j]],current);
      if(len(v)>23 || Math.abs(v[1])>Math.hypot(v[0],v[2])*.51 || !line(current,points[path[j]])) continue;
      if (j>i+1 && (dot(horizontal(v),horizontal(sub(points[path[i+1]],current)))<.76 ||
          dot(horizontal(v),horizontal(sub(points[path[j]],points[path[j-1]])))<.76)) continue;
      next=j;
      if(anchors.has(path[j]))break;
    }
    const firstAnchor=path.slice(i+1,next).findIndex(node=>anchors.has(node));
    if(firstAnchor>=0) next=i+1+firstAnchor;
    output.push(points[path[next]]);
    i=next;
  }
  return output;
}

function removeShortReversals(path) {
  const output=[];
  for (const node of path) {
    const match=output.lastIndexOf(node);
    if(match>0 && output.length-match<=10) output.length=match+1;
    else output.push(node);
  }
  return output;
}

function smoothRoute(controls) {
  const round=[];
  for(let i=0;i<controls.length;i++) {
    const p=controls[i], a=controls[(i+controls.length-1)%controls.length], b=controls[(i+1)%controls.length];
    const from=sub(a,p), to=sub(b,p);
    if(len(from)<.1||len(to)<.1)return null;
    if(dot(unit(from),unit(to))>.985) {
      const direction=horizontal(sub(p,a)), side=[-direction[2],0,direction[0]];
      let turn=null;
      for(const sign of [-1,1]) {
        const entering=lerp(p,a,.38), leaving=lerp(p,b,.44);
        const arc=[entering, add(lerp(entering,p,.65),side,sign*1.7),
          add(lerp(leaving,p,.7),side,sign*2.2), add(leaving,side,sign*1.4),leaving];
        if(arc.every((q,j)=>clear(q) && (!j||line(arc[j-1],q,1.05)))) {turn=arc;break;}
      }
      if(!turn)return null;
      round.push(...turn);
      continue;
    }
    let corner=null;
    for(const fraction of [.39,.27,.16,.08]) {
      const u=add(p,from,fraction),v=add(p,to,fraction);
      const curve=Array.from({length:7},(_,j)=>{
        const t=j/6;
        return lerp(lerp(u,p,t),lerp(p,v,t),t);
      });
      if(curve.every((q,j)=>clear(q) && (!j||line(curve[j-1],q,1.1)))){corner=curve;break;}
    }
    if(corner) round.push(...corner);
    else round.push(p);
  }
  const distributed=resampleLoop(round);
  for(let pass=0;pass<4;pass++) {
    for(let i=0;i<distributed.length;i++) {
      const left=distributed[(i+distributed.length-1)%distributed.length], right=distributed[(i+1)%distributed.length];
      const smoothed=lerp(distributed[i],lerp(left,right,.5),.56);
      if(clear(smoothed) && line(left,smoothed) && line(smoothed,right)) distributed[i]=smoothed;
    }
  }
  return roundSharpTurns(distributed);
}

function resampleLoop(path) {
  const distributed=[];
  let remaining=0;
  for(let i=0;i<path.length;i++) {
    const a=path[i],b=path[(i+1)%path.length],d=len(sub(b,a));
    if(d<.001)continue;
    while(remaining<d){distributed.push(lerp(a,b,remaining/d));remaining+=1.4;}
    remaining-=d;
  }
  if(len(sub(distributed.at(-1),distributed[0]))<.65)distributed.pop();
  return distributed;
}

function cubic(a,b,c,d) {
  const count=Math.max(8,Math.ceil((len(sub(b,a))+len(sub(c,b))+len(sub(d,c)))/.6));
  return Array.from({length:count+1},(_,i)=>{
    const t=i/count;
    const u=lerp(a,b,t), v=lerp(b,c,t), w=lerp(c,d,t);
    return lerp(lerp(u,v,t),lerp(v,w,t),t);
  });
}

function turnRate(a,b,c) {
  const incoming=sub(b,a), outgoing=sub(c,b);
  const span=Math.max(.1,(len(incoming)+len(outgoing))*.5);
  return Math.max(yaw(incoming,outgoing),Math.abs(pitch(incoming)-pitch(outgoing)))/span;
}

function maxTurnRate(path) {
  let rate=0;
  for(let i=1;i<path.length-1;i++) rate=Math.max(rate,turnRate(path[i-1],path[i],path[i+1]));
  return rate;
}

function findWiderTurn(path) {
  const mid=Math.floor(path.length*.5);
  const oldRate=maxTurnRate(path);
  let best=null, bestRate=oldRate*.75;
  for(const [before,after] of [[12,12],[8,16],[16,8],[18,18],[23,16],[16,23],[23,23],[9,9],[6,6],[4,4]]) {
    const i=mid-before, j=mid+after;
    const a=path[i], b=path[j];
    const incoming=unit(sub(a,path[i-1])), outgoing=unit(sub(path[j+1],b));
    const forward=horizontal(incoming), side=[-forward[2],0,forward[0]];
    const center=lerp(a,b,.5);
    const evaluate=curve=>{
      const rate=maxTurnRate([path[i-1],...curve,path[j+1]]);
      if(rate>=bestRate || !curve.every((p,k)=>clear(p) && (k===0 || line(curve[k-1],p,.6)))) return;
      bestRate=rate;
      best={i,j,curve};
    };
    for(const reach of [4,7,11,16]) {
      const entry=add(a,incoming,reach), exit=add(b,outgoing,-reach);
      evaluate(cubic(a,entry,exit,b));
      for(const sign of [-1,1]) for(const forwardOffset of [0,5,10,-5,15]) {
        const middle=add(add(center,forward,forwardOffset),side,sign*reach);
        for(const height of [0,3,-3,6,-6]) {
          const apex=add(middle,[0,height,0]);
          const tangent=side.map(axis=>axis*sign*reach*.55);
          if(!clear(apex)) continue;
          const first=cubic(a,entry,sub(apex,tangent),apex);
          const second=cubic(apex,add(apex,tangent),exit,b);
          evaluate(first.concat(second.slice(1)));
        }
      }
    }
  }
  return best;
}

function roundSharpTurns(path) {
  for(let pass=0;pass<10;pass++) {
    const n=path.length;
    const peaks=path.map((p,i)=>({ i, rate:turnRate(path[(i+n-1)%n],p,path[(i+1)%n]) }))
      .filter(turn=>turn.rate>28).sort((a,b)=>b.rate-a.rate);
    let changed=false;
    for(const {i} of peaks) {
      const start=(i+n-25)%n;
      const rotated=path.slice(start).concat(path.slice(0,start));
      const replacement=findWiderTurn(rotated.slice(0,51));
      if(!replacement) continue;
      const {i:left,j:right,curve}=replacement;
      path=resampleLoop(rotated.slice(0,left).concat(curve,rotated.slice(right+1)));
      changed=true;
      break;
    }
    if(!changed) break;
  }
  return path;
}

const airPockets=vents.map(Object.values);
const awayFromVents=p=>airPockets.every(v=>len(sub(p,v))>16);
const top=mainNodes.filter(node=>-points[node][1]<mainTop+(retry ? 75 : 27) && (retry || awayFromVents(points[node])));
const bottom=mainNodes.filter(node=>-points[node][1]>mainBottom-(retry ? 65 : 20) && (retry || awayFromVents(points[node])));
function throughPass(path,i) {
  const at=offset=>path[(i+offset+path.length)%path.length];
  const before=horizontal(sub(at(-2),at(-9))), middle=horizontal(sub(at(2),at(-2)));
  const after=horizontal(sub(at(9),at(2)));
  return dot(before,after)>.20 && dot(before,middle)>.18 && dot(middle,after)>.18;
}
const candidates=[];
const plans=[];
let candidatesWithOxygen=0;
const rejected={descent:0,return:0,corner:0,grade:0,coverage:0};
const minDepthSpan=retry ? Math.min(200,Math.max(25,main[0]*.55)) : 330;
for(let attempt=0;top.length && bottom.length && attempt<(retry ? 36 : 60);attempt++) {
  const start=top[(attempt*67+(retry ? 11 : 37))%top.length];
  const down=search(start,new Set(bottom.filter((_,i)=>i%13===attempt%13)),new Set(),null);
  if(down.length<2){rejected.descent++;continue;}
  const turn=down.at(-1);
  const avoid=new Set(down.slice(1,-1));
  const up=search(turn,new Set([start]),avoid,unit(sub(points[turn],points[down.at(-2)])));
  if(up.length<2){rejected.return++;continue;}
  const anchors=new Set([start,turn]);
  const route=down.concat(up.slice(1));
  const controls=shortcut(removeShortReversals(route),anchors).slice(0,-1);
  const depths=controls.map(p=>-p[1]);
  if(Math.max(...depths)-Math.min(...depths)<minDepthSpan){rejected.grade++;continue;}
  const smooth=smoothRoute(controls);
  if(!smooth || smooth.length<80){rejected.corner++;continue;}
  const coverage=ventCoverage(smooth);
  if(coverage.length<2) {
    rejected.coverage++;
    if(!daily) continue;
  } else candidatesWithOxygen++;
  let maxRise=0,maxYaw=0,sharpTurns=0;
  for(let i=0;i<smooth.length;i++) {
    const a=sub(smooth[i],smooth[(i+smooth.length-1)%smooth.length]), b=sub(smooth[(i+1)%smooth.length],smooth[i]);
    const change=yaw(a,b);
    maxRise=Math.max(maxRise,Math.abs(pitch(b)));
    maxYaw=Math.max(maxYaw,change);
    if(change>60) sharpTurns++;
  }
  const score=sharpTurns*180 + maxYaw*2 + maxRise - coverage.length*2;
  const candidate={points:smooth.map(point),ventIndices:coverage,score};
  if(daily) {
    const plan=makeDailyPlan(candidate);
    if(plan) {
      plans.push({plan,score});
      console.log(`PATROL_CANDIDATE points=${smooth.length} naturalPasses=${plan.approaches.length} pitch=${maxRise.toFixed(1)} yaw=${maxYaw.toFixed(1)} sharpTurns=${sharpTurns}`);
    }
    if(!retry && candidatesWithOxygen>=10 && plans.some(item=>item.plan.approaches.length>=2)) break;
  } else {
    candidates.push(candidate);
    console.log(`PATROL_CANDIDATE points=${smooth.length} naturalPasses=${coverage.length} pitch=${maxRise.toFixed(1)} yaw=${maxYaw.toFixed(1)} sharpTurns=${sharpTurns}`);
    if(candidates.length>=10) break;
  }
}
if (daily) {
  plans.sort((a,b)=>Math.min(2,b.plan.approaches.length)-Math.min(2,a.plan.approaches.length) || a.score-b.score);
  const plan=plans[0]?.plan ?? (retry ? findRoomLoop() : null);
  check(plan, `No patrol spline passed the terrain checks: ${JSON.stringify(rejected)}`);
  plan.searchTier=retry ? 'retry' : ['zero','one','two-plus'][Math.min(2,plan.approaches.length)];
  console.log(`PATROL_SELECTED tier=${plan.searchTier} naturalPasses=${plan.approaches.length}`);
  writeFileSync(outputPath,JSON.stringify(plan));
} else {
  check(candidates.length>0,`No smooth patrol loop through enough oxygen visits: ${JSON.stringify(rejected)}`);
  candidates.sort((a,b)=>a.score-b.score);
  writeFileSync(outputPath,JSON.stringify({candidates}));
}

function ventCoverage(path) {
  return airPockets.map((vent,index)=>path.some((p,i)=>len(sub(p,vent))<11&&throughPass(path,i)&&openVent(p,vent))?index:-1)
    .filter(index=>index>=0);
}

function findRoomLoop() {
  // A compact loop in one spacious chamber is preferable to a route through a wall.
  const stride=Math.max(1,Math.floor(mainNodes.length/128));
  for(const radius of [10,8,6]) for(let i=0;i<mainNodes.length;i+=stride) {
    const center=points[mainNodes[i]], count=Math.ceil(2*Math.PI*radius/1.4);
    const path=Array.from({length:count},(_,step)=>{
      const angle=2*Math.PI*step/count;
      return add(center,[Math.cos(angle)*radius,0,Math.sin(angle)*radius]);
    });
    if(!path.every(clear)) continue;
    const plan=makeDailyPlan({points:path.map(point),ventIndices:ventCoverage(path)});
    if(plan) return plan;
  }
  return null;
}

function makeDailyPlan(candidate) {
  const path=candidate.points.map(p=>[p.x,p.y,p.z]);
  const n=path.length;
  const at=i=>path[(i+n)%n];
  const meters=[0], stops=[], approaches=[];
  for(let i=0;i<n;i++) {
    const a=at(i-1), b=at(i), c=at(i+1), d=at(i+2);
    for(let step=0;step<4;step++) {
      const t=step*.25;
      const p=b.map((value,j)=>value+.5*t*((c[j]-a[j])+t*((2*a[j]-5*value+4*c[j]-d[j])+t*(3*(value-c[j])+d[j]-a[j]))));
      // Match the Unity post-check. The body sphere already encloses the lower rider capsule.
      if(p[1]>deep.startDepth || p[1]<deep.endDepth || hits(p,3.5) || hits(add(p,[0,3.35,0]),.58)) return null;
    }
    const segment=len(sub(c,b));
    if(segment<=.01) return null;
    meters.push(meters.at(-1)+segment);
  }
  for(const index of candidate.ventIndices) {
    const vent=airPockets[index];
    let closest=-1, distance=11;
    for(let i=0;i<n;i++) {
      const d=len(sub(path[i],vent));
      if(d>=distance || !throughPass(path,i) || !openVent(path[i],vent)) continue;
      closest=i; distance=d;
    }
    if(closest<0) continue;
    stops.push(point(vent)); approaches.push(meters[closest]);
  }
  return {points:candidate.points,meters,airPockets:stops,approaches};
}
