import assert from 'node:assert/strict';

export function checkRoute(plan, summary, fallback, deep) {
  assert.equal(summary?.status,'ready','No usable patrol route');
  const {points,meters,airPockets,approaches,searchTier} = plan;
  assert([points,meters,airPockets,approaches].every(Array.isArray));
  assert(points.length >= 4 && points.length <= 4096);
  assert.equal(points.length,summary.points);
  assert.equal(meters.length,points.length+1);
  assert.equal(meters[0],0);
  assert(airPockets.length <= 128);
  assert.equal(airPockets.length,approaches.length);
  assert.equal(approaches.length,summary.approaches);
  for (const p of [...points,...airPockets]) {
    assert([p.x,p.y,p.z].every(Number.isFinite));
    assert(Math.abs(p.x)<=10000 && Math.abs(p.z)<=10000 &&
      p.y>=deep.endDepth && p.y<=deep.startDepth,'Patrol outside deep layer');
  }
  for (const [i,a] of points.entries()) {
    const b = points[(i+1)%points.length];
    const distance = Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
    const end = meters[i+1];
    assert(Number.isFinite(end) && end > meters[i] && end <= 20000 &&
      distance > .01 && Math.abs(end-meters[i]-distance)<.02,'Bad route segment ' + i);
  }
  for (const t of approaches) assert(Number.isFinite(t) && t>=0 && t<meters.at(-1),'Invalid approach');
  assert.equal(searchTier,summary.searchTier);
  if (fallback && searchTier !== 'retry')
    assert.equal(searchTier,['zero','one','two-plus'][Math.min(2,approaches.length)]);
}
