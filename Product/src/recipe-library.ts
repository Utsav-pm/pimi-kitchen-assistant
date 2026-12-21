// Read-only recipe library consulted when the owner says they will provide a
// recipe. A library match is only ever a session draft: the owner checks the
// ingredients and approves the steps before anything reaches the cook.
import {libraryRecipes} from './recipe-library-data.ts';

export type LibraryRecipe={name:string;cuisine:string|null;servings:number|null;ingredients:{item:string;quantity:string;unit:string}[];steps:string[];source:{channel:string;title:string;url:string}};
export type LibraryMatch={recipe:LibraryRecipe;exact:boolean;score:number};

let override:LibraryRecipe[]|null|undefined;
// Tests replace the library (or disable it with null); undefined restores normal behavior.
export function setRecipeLibraryForTests(value:LibraryRecipe[]|null|undefined){override=value;}
export function recipeLibraryEnabled(){
  if(override!==undefined)return override!==null;
  // On by default (owner decision, 9 November 2026) so Test and Jio behave identically from one image.
  return !['0','off','false','no'].includes(String(process.env.PIMI_RECIPE_LIBRARY||'').trim().toLowerCase());
}
const library=()=>override===undefined?libraryRecipes:override||[];

const ignored=new Set(['recipe','the','a','style','homemade','home','made']);
export function nameTokens(name:string){
  return name.normalize('NFKC').toLowerCase().replace(/&/g,' and ').split(/[^\p{L}\p{N}]+/u).filter(t=>t&&!ignored.has(t));
}
function joins(tokens:string[]):Set<string>{
  if(tokens.length>6)return new Set([tokens.join('')]);
  const out=new Set<string>();
  const walk=(rest:string[],prefix:string)=>{if(!rest.length){out.add(prefix);return;}rest.forEach((t,i)=>walk([...rest.slice(0,i),...rest.slice(i+1)],prefix+t));};
  walk(tokens,'');return out;
}
function distance(a:string,b:string){
  if(Math.abs(a.length-b.length)>1)return 2;
  const row=Array.from({length:b.length+1},(_v,i)=>i);
  for(let i=1;i<=a.length;i++){let prev=row[0];row[0]=i;for(let j=1;j<=b.length;j++){const cur=row[j];row[j]=Math.min(row[j]+1,row[j-1]+1,prev+(a[i-1]===b[j-1]?0:1));prev=cur;}}
  return row[b.length];
}
const similar=(a:string,b:string)=>a===b||Math.min(a.length,b.length)>=5&&distance(a,b)<=1||Math.min(a.length,b.length)>=4&&Math.abs(a.length-b.length)===1&&(a.startsWith(b)||b.startsWith(a));

// A query word written without spaces ("buttermasala") may cover two words.
function split(query:string[],candidate:string[]){
  return query.flatMap(q=>{
    if(candidate.some(c=>similar(q,c)))return [q];
    for(const a of candidate)for(const b of candidate)if(a!==b&&q===a+b)return [a,b];
    return [q];
  });
}
function score(queryName:string,recipe:LibraryRecipe):LibraryMatch|undefined{
  const q=nameTokens(queryName),c=nameTokens(recipe.name);
  if(!q.length||!c.length)return;
  const cj=joins(c);
  if([...joins(q)].some(j=>cj.has(j)))return {recipe,exact:true,score:1};
  const query=split(q,c),used=new Set<number>();
  for(const token of query){const index=c.findIndex((t,i)=>!used.has(i)&&similar(token,t));if(index<0)return;used.add(index);}
  return {recipe,exact:false,score:used.size/c.length};
}

// Returns one clear match, or up to three close alternatives for the owner to pick.
export function findLibraryRecipes(names:string[]):LibraryMatch[]{
  if(!recipeLibraryEnabled())return [];
  const best=new Map<LibraryRecipe,LibraryMatch>();
  for(const name of names)for(const recipe of library()){const m=score(name,recipe);if(m&&(!best.has(recipe)||best.get(recipe)!.score<m.score))best.set(recipe,m);}
  const ranked=[...best.values()].sort((a,b)=>Number(b.exact)-Number(a.exact)||b.score-a.score||a.recipe.name.length-b.recipe.name.length||a.recipe.name.localeCompare(b.recipe.name));
  const exact=ranked.filter(m=>m.exact);
  if(exact.length)return exact.slice(0,3);
  if(ranked.length===1||ranked.length&&ranked[0].score>=0.99&&ranked[1].score<0.99)return [ranked[0]];
  return ranked.slice(0,3);
}

const cut=(value:string,max:number)=>value.length<=max?value:value.slice(0,max-1).trimEnd()+'…';
export const libraryMethod=(recipe:LibraryRecipe)=>recipe.steps.map((s,i)=>`${i+1}. ${s}`).join('\n');
// Shape accepted by the existing dish operation; saved as a draft variant.
export function libraryDishOperation(recipe:LibraryRecipe){
  return {type:'dish',name:recipe.name,aliases:[recipe.name],occasions:[],complete:true,yield:recipe.servings,references:[recipe.source.url],
    ingredients:recipe.ingredients.slice(0,80).map(i=>({name:cut(i.item,100),quantity:cut([i.quantity,i.unit].filter(Boolean).join(' '),100)})),
    method:cut(libraryMethod(recipe),8000)};
}
// The source channel of a library recipe by its link, e.g. "Your Food Lab".
export const libraryRecipeByUrl=(url:string)=>library().find(r=>r.source.url===url);
export const libraryChannel=(url:string)=>library().find(r=>r.source.url===url)?.source.channel||'';
export const libraryOrigin=(recipe:LibraryRecipe)=>cut([recipe.source.channel,recipe.source.url].filter(Boolean).join(' · '),300);
