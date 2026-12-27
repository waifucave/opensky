import { paintings } from "../../src/pointer-art.mjs";
import { timeline } from "../../src/pointer-motion.mjs";

export const colors = ["#1767D2","#E96214","#16AA70","#FBF2D9","#121322","#E61722","#A048D0","#FFFFFF","#000000"];
export const cells = [], strips = [];
const sample = (kind, ms, extra) => ({ kind, ms, ...extra });
const times = (kind, moments, extra) => moments.map((ms) => sample(kind,ms,extra));

function strip(name, title, samples, dark = false) {
  const start = cells.length;
  for (const cell of samples) cells.push({ scale: 3, day: 0, x: 27, y: 25, width: 76, height: 72, ...cell });
  strips.push({ name, title, start, count: samples.length, dark });
}

strip("click","Click and right-click",times("click",[0,40,60,100,170,240]));
strip("double","Double-click",times("double",[0,60,130,190,230,270,340,410],{day:1}),true);
strip("thinking","One sway",times("think",[0,200,350,700,1050,1200,1400]));
strip("hold","Taking hold and letting go",[...times("drag",[0,60,120]),...times("drop",[0,100,200])],true);
strip("appear","Appearing and leaving",[...times("appear",[0,60,150,300,550]),...times("done",[210,330,390,450])]);
strip("short","Short move",times("move",[0,80,170,260,340],{delta:[94,8],width:170,height:84,scale:2}));
strip("long","Long move",times("move",[0,150,310,470,620],{delta:[192,76],width:272,height:152,scale:2}),true);
strip("refusal","Refusal",times("refused",[0,20,70,110,160,420,750,980,1200]),true);
strip("edge","Refusal at the right edge",times("refused",[0,20,70,110,160,420,980,1200],{day:1,x:48,flip:-1}));
strip("reduced","Reduce Motion",times("refused",[0,20,70,110,420,750,980,1200],{reduce:true}));
strip("red","A red agent with Reduce Motion",times("refused",[0,20,70,110,420,750,980,1200],{day:5,reduce:true}),true);
strip("scale","Glass at 1×, 2× and 3×", [1,2,3].flatMap((scale) =>
  ["rest","click","wait"].map((kind) => sample(kind,kind === "click" ? 80 : 0,{scale,label:scale+"× "+kind}))));
strip("colors","Agent colours",colors.map((label,day) => sample("rest",0,{day,label})),true);
strip("lights","Rest, thinking, pressing and waiting", [0,1].flatMap((day) =>
  ["rest","think","click","wait"].map((kind) => sample(kind,kind === "think" ? 700 : kind === "click" ? 80 : 0,{day,label:kind}))));

export function gallery() {
  const start = performance.now();
  const install = Object.fromEntries(colors.map((hex,i) => [i,paintings(hex)]));
  const motion = timeline();
  console.log("One-time artwork for", colors.length, "colours in ms", (performance.now()-start).toFixed(2),
    "bytes for first colour and tracks", JSON.stringify({install:install[0],motion}).length);
  return JSON.stringify({ motion, install, cells });
}
