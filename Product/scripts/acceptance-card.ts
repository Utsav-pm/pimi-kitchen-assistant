// Deterministic, dependency-free synthetic recipe note for vision tests.
import {deflateSync} from 'node:zlib';
import {writeFileSync} from 'node:fs';
const glyphs:Record<string,string>={
  A:'01110 10001 10001 11111 10001 10001 10001',B:'11110 10001 10001 11110 10001 10001 11110',C:'01111 10000 10000 10000 10000 10000 01111',D:'11110 10001 10001 10001 10001 10001 11110',
  E:'11111 10000 10000 11110 10000 10000 11111',F:'11111 10000 10000 11110 10000 10000 10000',G:'01111 10000 10000 10111 10001 10001 01111',H:'10001 10001 10001 11111 10001 10001 10001',
  I:'11111 00100 00100 00100 00100 00100 11111',J:'00111 00010 00010 00010 10010 10010 01100',K:'10001 10010 10100 11000 10100 10010 10001',L:'10000 10000 10000 10000 10000 10000 11111',
  M:'10001 11011 10101 10101 10001 10001 10001',N:'10001 11001 10101 10011 10001 10001 10001',O:'01110 10001 10001 10001 10001 10001 01110',P:'11110 10001 10001 11110 10000 10000 10000',
  Q:'01110 10001 10001 10001 10101 10010 01101',R:'11110 10001 10001 11110 10100 10010 10001',S:'01111 10000 10000 01110 00001 00001 11110',T:'11111 00100 00100 00100 00100 00100 00100',
  U:'10001 10001 10001 10001 10001 10001 01110',V:'10001 10001 10001 10001 10001 01010 00100',W:'10001 10001 10001 10101 10101 11011 10001',X:'10001 10001 01010 00100 01010 10001 10001',
  Y:'10001 10001 01010 00100 00100 00100 00100',Z:'11111 00001 00010 00100 01000 10000 11111','0':'01110 10001 10011 10101 11001 10001 01110','1':'00100 01100 00100 00100 00100 00100 01110',
  '2':'01110 10001 00001 00010 00100 01000 11111','3':'11110 00001 00001 01110 00001 00001 11110','4':'00010 00110 01010 10010 11111 00010 00010','5':'11111 10000 10000 11110 00001 00001 11110',
  '6':'01110 10000 10000 11110 10001 10001 01110','7':'11111 00001 00010 00100 01000 01000 01000','8':'01110 10001 10001 01110 10001 10001 01110','9':'01110 10001 10001 01111 00001 00001 01110',
  '/':'00001 00001 00010 00100 01000 10000 10000',':':'00000 00100 00100 00000 00100 00100 00000','-':'00000 00000 00000 11111 00000 00000 00000',' ':'00000 00000 00000 00000 00000 00000 00000',
};
function crc(data:Buffer){let value=0xffffffff;for(const byte of data){value^=byte;for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0);}return (value^0xffffffff)>>>0;}
function chunk(type:string,data:Buffer){const name=Buffer.from(type),out=Buffer.alloc(data.length+12);out.writeUInt32BE(data.length,0);name.copy(out,4);data.copy(out,8);out.writeUInt32BE(crc(Buffer.concat([name,data])),data.length+8);return out;}
export function renderAcceptanceCard(lines:string[]):Buffer{
  const width=640,height=640,pixels=Buffer.alloc(width*height*3);
  if(lines.length>6||lines.some(line=>line.length>24))throw Error('Synthetic note exceeds layout.');
  for(const [lineIndex,line] of lines.entries())for(const [column,char] of [...line.toUpperCase()].entries()){
    const glyph=glyphs[char];if(!glyph)throw Error('Unsupported fixture glyph.');
    glyph.split(' ').forEach((row,y)=>[...row].forEach((value,x)=>{if(value!=='1')return;for(let dy=0;dy<4;dy++)for(let dx=0;dx<4;dx++){const i=((45+lineIndex*90+y*4+dy)*width+35+column*24+x*4+dx)*3;pixels.fill(255,i,i+3);}}));
  }
  const raw=Buffer.alloc((width*3+1)*height);for(let y=0;y<height;y++)pixels.copy(raw,y*(width*3+1)+1,y*width*3,(y+1)*width*3);
  const header=Buffer.alloc(13);header.writeUInt32BE(width,0);header.writeUInt32BE(height,4);header[8]=8;header[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}
if(process.argv[1]?.endsWith('/acceptance-card.ts')&&process.argv[2])writeFileSync(process.argv[2],renderAcceptanceCard(['CARROT DAL','2 carrots','Lentils: amount unknown','NO GHEE']));
