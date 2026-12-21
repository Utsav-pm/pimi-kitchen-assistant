import {test} from 'node:test';
import assert from 'node:assert/strict';
import {flowBasis} from '../src/owner-meal-flow.ts';
import type {MealSession,MealState,RecipeFlow} from '../src/meal-domain.ts';

const task:MealSession={id:'session:flow',kind:'session',version:1,source:'owner-input',updatedAt:'2026-11-13T09:00:00Z',date:'2026-11-13',occasion:'dinner',status:'open',ownerBinding:'owner:initial',cookBinding:'cook:initial',mealIds:[],sources:['owner-input'],permissions:[],recipeKnown:null,recipeFinalized:false,methodFinalized:false,recipeChoices:[]};
const state:MealState={home:'home:initial',revision:1,records:{[task.id]:task}};
const flow:RecipeFlow={source:'owner',steps:null,ingredients:null,options:[],recipe:null,stock:null,sentAt:null,notFound:false,draft:{text:'Boil the rice.',source:'owner-input'},cookMessageId:null};
const basis=(recipeFlow:RecipeFlow)=>flowBasis(state,{...task,recipeFlow});

test('recipe-flow button identity survives JSON object and nested draft key reordering',()=>{
  const reordered=Object.fromEntries(Object.entries(flow).reverse()) as RecipeFlow;
  reordered.draft={source:flow.draft!.source,text:flow.draft!.text};
  assert.notEqual(JSON.stringify(reordered),JSON.stringify(flow));
  assert.equal(basis(reordered),basis(flow));
});

test('real recipe edits, selection order and send state still invalidate old buttons',()=>{
  const changes:Partial<RecipeFlow>[]=[{source:'cook'},{steps:'Steam the rice.'},{ingredients:'Rice 200 g'},{recipe:'Rice'},
    {stock:'ready'},{sentAt:'2026-11-13T09:01:00Z'},{notFound:true},{cookMessageId:'meal-message:sent'},
    {draft:{text:'A different method.',source:'owner-input'}},{draft:{text:flow.draft!.text,source:'another-input'}}];
  for(const change of changes)assert.notEqual(basis({...flow,...change}),basis(flow));
  assert.notEqual(basis({...flow,options:['first','second']}),basis({...flow,options:['second','first']}));
});
