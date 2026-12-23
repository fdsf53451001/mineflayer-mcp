// @ts-nocheck
// A small world without a server: flat stone below y 64, the cells and the bag given, and a player that places, digs and
// crafts in it at once. It walks nowhere by itself: a test that needs a walk sets bot.pathfinder.walk.
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.MC_DATA_ROOT ??= mkdtempSync(path.join(tmpdir(), 'world-'));
const req = createRequire(import.meta.url);
export const { Vec3 } = req('vec3');
export const registry = req('prismarine-registry')('1.21.11');
const Block = req('prismarine-block')(registry);
const { Recipe } = req('prismarine-recipe')(registry);
export function world(cells: Record<string, string>, inv: Record<string, number>, pos: number[] = [0.5, 64, 0.5]): any {
  const map = new Map(Object.entries(cells));
  const items = Object.entries(inv).map(([name,count])=>({name,count,type:registry.itemsByName[name].id,stackSize:64}));
  const live=()=>items.filter(i=>i.count>0);
  const add=(name,n)=>{const i=items.find(i=>i.name===name); if(i)i.count+=n; else items.push({name,count:n,type:registry.itemsByName[name].id,stackSize:64});};
  const name=p=>map.get(`${p.x},${p.y},${p.z}`)??(p.y<64?'stone':'air');
  const blockAt=p=>{const f=p.floored();const b=Block.fromStateId(registry.blocksByName[name(f)].defaultState,0);b.position=f;return b;};
  const raycast=(from,dir,range)=>{const own=from.floored();for(let d=0;d<=range;d+=0.02){const p=from.plus(dir.scaled(d)).floored();if(blockAt(p).boundingBox==='block')return{position:p};}return null;};
  const log=[];
  const ITEM2BLOCK={redstone:'redstone_wire'};
  const bot=Object.assign(new EventEmitter(),{registry,username:'rev',health:20,food:20,entities:{},players:{},game:{dimension:'overworld'},heldItem:null,oxygenLevel:20,
    entity:{position:new Vec3(...pos),velocity:new Vec3(0,0,0),onGround:true,effects:{},height:1.8,width:.6,yaw:0,pitch:0},
    inventory:{items:live,slots:[],emptySlotCount:()=>20},blockAt,world:{raycast},
    canSeeBlock:b=>{const eye=bot.entity.position.offset(0,1.62,0),v=b.position.offset(.5,.5,.5).minus(eye),n=v.norm();return !!raycast(eye,v.scaled(1/n),n)?.position.equals(b.position);},
    findBlocks:({matching,maxDistance,count=1})=>[...map.keys()].map(k=>new Vec3(...k.split(',').map(Number))).filter(p=>{const b=blockAt(p);return (typeof matching==='function'?matching(b):[matching].flat().includes(b.type))&&p.distanceTo(bot.entity.position)<=maxDistance;}).slice(0,count),
    findBlock:o=>{const p=bot.findBlocks({...o,count:1})[0];return p?blockAt(p):null;},
    recipesAll:(id,m)=>Recipe.find(id,m),
    recipesFor:(id,m,c,table)=>Recipe.find(id,null).filter(r=>(!r.requiresTable||table)&&r.delta.every(d=>d.count>0||(live().find(i=>i.type===d.id)?.count??0)>=-d.count)),
    craft:async(r,n)=>{for(let k=0;k<n;k++)for(const d of r.delta)add(registry.items[d.id].name,d.count);log.push('craft '+registry.items[r.result.id].name);},
    equip:async i=>{bot.heldItem=i;},unequip:async()=>{bot.heldItem=null;},digTime:()=>1,stopDigging(){},clearControlStates(){},setControlState(){},getControlState:()=>false,waitForTicks:async()=>{},lookAt:async()=>{},look:async()=>{},supportFeature:()=>false,closeWindow(){},
    _placeBlockWithOptions:async(ref,face)=>{const p=ref.position.plus(face),n=bot.heldItem.name;add(n,-1);map.set(`${p.x},${p.y},${p.z}`,ITEM2BLOCK[n]??n);log.push(`placed ${n} at ${p}`);bot.onPlace?.(p,n);},
    dig:async b=>{log.push(`dig ${b.name} at ${b.position} from ${bot.entity.position} (eye distance ${bot.entity.position.offset(0,1.62,0).distanceTo(b.position.offset(.5,.5,.5)).toFixed(1)})`);map.set(`${b.position.x},${b.position.y},${b.position.z}`,'air');},
    pathfinder:{movements:{canDig:true,blocksToAvoid:new Set()},goal:null,thinkTimeout:5000,setMovements(m){this.movements=m;},stop(){},setGoal(g){this.goal=g;},isMining:()=>false,bestHarvestTool:()=>null,walk:null,
      async goto(g){log.push('walk '+g.constructor.name+' canDig='+this.movements.canDig);if(this.walk)return this.walk(g);throw Object.assign(new Error('No path to the goal!'),{name:'NoPath'});}}});
  const ac=new AbortController();
  const ctx={bot,signal:ac.signal,check(){ac.signal.throwIfAborted();},progress(t){},memory:{data:{storage:[],places:{}}},body:{server:'x'}};
  return {bot,ctx,map,items,log,live};
}
