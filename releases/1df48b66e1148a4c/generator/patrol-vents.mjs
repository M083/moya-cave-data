const add = (a, b, t = 1) => a.map((v, i) => v + b[i] * t);
const sub = (a, b) => add(a, b, -1);
const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
const cross = ([x,y,z], [a,b,c]) => [y*c-z*b, z*a-x*c, x*b-y*a];
const length = v => Math.hypot(...v);
const unit = v => v.map(axis => axis / Math.max(length(v), 1e-8));
const up = [0,1,0], down = [0,-1,0];
const offsets = Array.from({length:9}, (_, i) => i === 8 ? [0,0,0] : [Math.cos(i*Math.PI/4),0,Math.sin(i*Math.PI/4)]);

// The restore code raycasts against the current chunk and ignores back faces.
function raycast(faces, origin, direction, range) {
  let nearest = range, hit = null;
  for (const {a, e, f, normal} of faces) {
    const p = cross(direction, f), determinant = dot(e, p);
    if (determinant <= 1e-8) continue;
    const t = sub(origin, a), u = dot(t, p) / determinant;
    if (u < -1e-7 || u > 1+1e-7) continue;
    const q = cross(t, e), v = dot(direction, q) / determinant;
    if (v < -1e-7 || u+v > 1+1e-7) continue;
    const distance = dot(f, q) / determinant;
    if (distance < 0 || distance > nearest) continue;
    nearest = distance;
    hit = {distance, normal};
  }
  return hit;
}

function floorVent(faces, size, draw) {
  const samples = Math.min(48, faces.length), first = draw % faces.length;
  for (let i=0; i<samples; i++) {
    const {normal, center} = faces[(first + Math.floor(i*faces.length/samples)) % faces.length];
    const [x,y,z] = center;
    if (normal[1]<.97 || x<2 || z<2 || x>size-2 || z>size-2 || y<.5 || y>size-4.8) continue;
    if (offsets.every(offset => {
      const origin = add(add(center, offset, 1.7), up, .45);
      const hit = raycast(faces, origin, down, .9);
      if (!hit || Math.abs(.45-hit.distance)>.18 || hit.normal[1]<.94) return false;
      return !raycast(faces, add(origin, down, hit.distance-.02), up, 4.65);
    })) return center;
  }
  return null;
}

function wallVent(faces, size, draw, floor) {
  const samples = Math.min(40, faces.length), first = draw % faces.length;
  for (let i=0; i<samples; i++) {
    const {normal, center} = faces[(first + Math.floor(i*faces.length/samples)) % faces.length];
    if (Math.abs(normal[1])>.38 || dot(normal,normal)<.9) continue;
    const forward = unit([normal[0],0,normal[2]]);
    const base = add(center,forward,2.65), [x,y,z] = base;
    if (x<5 || z<5 || x>size-5 || z>size-5 || y<2 || y>size-5 || (floor && length(sub(floor,base))<9)) continue;
    const backing = raycast(faces,base,forward.map(v=>-v),2.8);
    if (!backing || backing.distance<2.4) continue;
    if (!offsets.every((offset,j) => (j===8 || !raycast(faces,base,offset,1.85)) &&
        !raycast(faces,add(base,offset,1.85),up,4.75))) continue;
    const water = add(center,normal,.005), toAir = sub(add(base,up,4),water);
    return {base:raycast(faces,water,unit(toAir),length(toAir)) ? null : base};
  }
  return null;
}

export function predictPatrolVents({header, payload}, density) {
  const deep = header.biomeLayers.at(-1), size = header.chunkPhysicalSize;
  const attempts = new Map(), points = [];
  header.chunks.forEach((chunk,index) => {
    const origin = [chunk.worldPosition.x,chunk.worldPosition.y,chunk.worldPosition.z];
    const midpoint = origin[1] + size*.5;
    if (chunk.vertexCount === 0 || midpoint > deep.startDepth || midpoint < deep.endDepth) return;
    const faces = [];
    const vertex = i => [0,1,2].map(axis=>payload.readFloatLE(chunk.vertexByteOffset+i*12+axis*4));
    for (let i=0; i<chunk.vertexCount; i+=3) {
      const a=vertex(i), b=vertex(i+1), c=vertex(i+2), e=sub(b,a), f=sub(c,a);
      faces.push({a,e,f,center:add(add(a,b),c).map(v=>v/3),normal:unit(cross(e,f))});
    }
    function register(base) {
      const [x,y,z]=add(add(origin,base),up,4);
      points.push({x,y,z});
    }
    const draw=(header.seed^Math.imul(index,73856093))&0x7fffffff;
    const floor=draw%1000<density*1000 ? floorVent(faces,size,draw) : null;
    if (floor) register(floor);
    const band=Math.floor(-midpoint/size), used=attempts.get(band)??0;
    if (used>=Math.round(5*density)) return;
    const wall=wallVent(faces,size,(header.seed^Math.imul(index,19349663))&0x7fffffff,floor);
    if (wall) {
      attempts.set(band,used+1);
      if (wall.base) register(wall.base);
    }
  });
  return points;
}
