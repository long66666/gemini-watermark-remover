import sharp from 'sharp';
import { writeFileSync } from 'fs';
const B  = '/Users/lohnchen/Downloads/Gemini_Generated_Image_fxgknrfxgknrfxgk.png';
const Wt = '/Users/lohnchen/Downloads/Gemini_Generated_Image_fxgknrfxgknrfxgk (1).png';
const load = async (f) => { const {data,info} = await sharp(f).ensureAlpha().raw().toBuffer({resolveWithObject:true}); return {d:data,W:info.width,H:info.height}; };
const b = await load(B), w = await load(Wt);
const W = b.W;
const px = (im,x,y,c) => im.d[(y*W+x)*4+c];

// Mark box with margin
const X0=872, Y0=872, S=64;

// Local background = median of a ring just outside the mark, per channel.
const ringBg = (im) => {
  const out=[];
  for (let c=0;c<3;c++){
    const v=[];
    for (let y=Y0-12;y<Y0+S+12;y++) for (let x=X0-12;x<X0+S+12;x++){
      if (x>=X0&&x<X0+S&&y>=Y0&&y<Y0+S) continue;
      if (x<0||y<0||x>=W||y>=im.H) continue;
      v.push(px(im,x,y,c));
    }
    v.sort((a,z)=>a-z); out.push(v[v.length>>1]);
  }
  return out;
};
const bgB = ringBg(b), bgW = ringBg(w);
console.log('local bg  black=',bgB,' white=',bgW);

// obs_w - obs_b = (1-a)(bg_w - bg_b)  ->  a = 1 - (obs_w-obs_b)/(bg_w-bg_b)
// C = (obs_b - (1-a)*bg_b)/a
const tpl = new Uint8ClampedArray(S*S*4);
let maxA=0, nInk=0;
for (let ty=0;ty<S;ty++) for (let tx=0;tx<S;tx++){
  const x=X0+tx, y=Y0+ty;
  let aSum=0;
  for(let c=0;c<3;c++){
    const denom = bgW[c]-bgB[c];
    const a = 1 - (px(w,x,y,c)-px(b,x,y,c))/denom;
    aSum += a;
  }
  let a = aSum/3;
  a = Math.min(1, Math.max(0, a));
  const i=(ty*S+tx)*4;
  if (a < 0.02) { tpl[i+3]=0; continue; }
  for(let c=0;c<3;c++){
    const C = (px(b,x,y,c) - (1-a)*bgB[c]) / a;
    tpl[i+c] = Math.round(Math.min(255,Math.max(0,C)));
  }
  tpl[i+3] = Math.round(a*255);
  if (a>maxA) maxA=a;
  if (a>0.05) nInk++;
}
console.log(`template ${S}x${S}: max alpha=${maxA.toFixed(3)}, ink pixels=${nInk}`);

await sharp(Buffer.from(tpl.buffer),{raw:{width:S,height:S,channels:4}}).png().toFile('/tmp/template.png');
await sharp(Buffer.from(tpl.buffer),{raw:{width:S,height:S,channels:4}}).resize(384,384,{kernel:'nearest'}).png().toFile('/tmp/template-big.png');
writeFileSync('/tmp/template.json', JSON.stringify({size:S, data:Array.from(tpl)}));
console.log('-> /tmp/template.png  /tmp/template-big.png');
