// The page poses are numerical samples of the design page's state() at
// the instants in states.mjs. They are independent of the driver timeline.
// Repaint that row with Canvas, alongside real AppKit, GDI+ and Cairo output.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { cells, colors, strips } from "./states.mjs";
import { paintings } from "../../src/pointer-art.mjs";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") throw new Error("Hosted proof only");
const [input,out] = process.argv.slice(2);
mkdirSync(out,{recursive:true});
const poses = JSON.parse(readFileSync(new URL("./page-poses.json",import.meta.url)));
if (poses.length !== cells.length) throw new Error("Missing page samples");
const systems = { macOS:"pointer-mac", Windows:"pointer-windows", X11:"pointer-linux-with" };
const native = Object.entries(systems).map(([name,dir]) => ({
  name, files:cells.map((_,i) => readFileSync(path.join(input,dir,"frame-"+i+".png")).toString("base64")),
}));
const inks = colors.map((color) => paintings(color).slice(10,17));
const browser = await chromium.launch({channel:"chrome",headless:true});
try {
  const page = await browser.newPage();
  const results = await page.evaluate(async ({ native, inks, cells, strips, poses }) => {
    const canvas = (width,height) => {
      const c = document.createElement("canvas");
      c.width = width; c.height = height;
      return c.getContext("2d",{willReadFrequently:true});
    };
    const load = async (data) => {
      const image = new Image();
      image.src = "data:image/png;base64,"+data;
      await image.decode();
      return image;
    };
    const art = await Promise.all(inks.map((row) => Promise.all(row.map(load))));
    function reference(cell, p) {
      const {scale,day,width,height,flip} = cell;
      const c = canvas(width*scale,height*scale);
      c.scale(scale,scale);
      c.translate(p.x,p.y);
      c.scale(flip ?? 1,1);
      if (p.turn) {
        c.translate(9.5,11);
        c.rotate(p.turn);
        c.translate(-9.5,-11);
      }
      if (p.along) {
        c.rotate(p.dir);
        c.scale(1+p.along,1-p.along*.7);
        c.rotate(-p.dir);
      }
      c.rotate(p.rot ?? 0);
      c.scale(p.scale ?? 1,p.scale ?? 1);
      if (p.blur) c.filter = "blur("+p.blur*scale+"px)";
      const red = p.red ?? 0, opacity = p.alpha ?? 1;
      function halo(color,amount) {
        if (!amount) return;
        c.globalAlpha = opacity;
        const fill = c.createRadialGradient(10,11,2,10,11,25);
        for (const [stop,a] of [[0,.36],[.55,.13],[1,0]]) fill.addColorStop(stop,"rgba("+color+","+(a*amount)+")");
        c.fillStyle = fill;
        c.fillRect(-18,-17,56,56);
      }
      if (day < 2) halo(day === 0 ? "58,150,255" : "255,140,50",1-red);
      else {
        c.globalAlpha = opacity*(1-red);
        c.drawImage(art[day][5],-16,-16,56,56);
      }
      halo("255,32,48",2.3*red);
      function layer(i,k) {
        c.globalAlpha = opacity*k;
        c.drawImage(art[day][i],-3,-3,32,32);
      }
      layer(0,1);
      if (p.light) layer(...p.light);
      if (red) layer(4,red);
      return c.canvas;
    }
    function difference(a,b) {
      if (a.width !== b.width || a.height !== b.height) throw new Error("Frame dimensions changed");
      const data = (image) => {
        const c = canvas(image.width,image.height);
        c.drawImage(image,0,0);
        return c.getImageData(0,0,image.width,image.height).data;
      };
      const x = data(a), y = data(b);
      let err = 0, mass = 0;
      for (let i=0; i<x.length; i+=4) {
        const l = x[i+3], r = y[i+3];
        mass += Math.max(l,r);
        err += Math.abs(l-r);
        for (let k=0;k<3;k++) err += Math.abs(l*x[i+k]-r*y[i+k])/255;
      }
      return mass ? err/(4*mass) : 0;
    }
    const result = [];
    for (const strip of strips) {
      const { start, count, dark, name } = strip;
      const part = cells.slice(start,start+count);
      const zoom = name === "long" ? 1.4 : name === "short" ? 2 : 3;
      const w = Math.ceil(part[0].width*zoom), h = Math.ceil(part[0].height*zoom);
      const label = 168, header = 105, gap = 6;
      const c = canvas(label+count*(w+gap)+22,header+4*(h+gap)+22);
      c.fillStyle = dark ? "#10151d" : "#eef2f7";
      c.fillRect(0,0,c.canvas.width,c.canvas.height);
      c.fillStyle = dark ? "#f5f7fb" : "#17202d";
      c.font = "600 30px sans-serif";
      c.fillText(strip.title,24,44);
      const errors = [];
      for (const [j,cell] of part.entries()) {
        const index = start+j, x = label+j*(w+gap);
        c.fillStyle = dark ? "#b9c6d6" : "#425569";
        c.font = "500 18px sans-serif";
        c.textAlign = "center";
        c.fillText(cell.label ?? cell.ms+" ms",x+w/2,header-16);
        const ref = reference(cell,poses[index]);
        for (let r=0;r<=native.length;r++) {
          const y = header+r*(h+gap);
          const source = r ? native[r-1] : null;
          const picture = source ? await load(source.files[index]) : ref;
          c.fillStyle = dark ? "#202938" : "#ffffff";
          c.fillRect(x,y,w,h);
          c.imageSmoothingEnabled = name !== "scale";
          c.drawImage(picture,x,y,w,h);
          if (!j) {
            c.textAlign = "left";
            c.fillStyle = dark ? "#edf2fc" : "#233344";
            c.font = "600 20px sans-serif";
            const custom = ["colors","red"].includes(name);
            c.fillText(source?.name ?? (custom ? "Canvas" : "Page"),24,y+h/2+7);
          }
          if (source) errors.push({ system:source.name, index, error:difference(ref,picture) });
        }
      }
      result.push({ name, png:c.canvas.toDataURL("image/png").split(",")[1], errors });
    }
    return result;
  },{ native, inks, cells, strips, poses });
  const failures = [];
  for (const { name,png,errors } of results) {
    writeFileSync(path.join(out,name+".png"), Buffer.from(png,"base64"));
    console.log(name, "largest pixel difference, weighted by opacity", Math.max(...errors.map((e) => e.error)).toFixed(4));
    for (const row of errors) if (row.error > (name === "appear" ? .40 : .16)) failures.push({ name,...row });
  }
  if (failures.length) throw new Error("Native frames differ from the page: "+JSON.stringify(failures));
} finally { await browser.close(); }
