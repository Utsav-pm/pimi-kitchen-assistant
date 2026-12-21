import {test} from 'node:test';
import assert from 'node:assert/strict';
import {findLibraryRecipes,libraryDishOperation,recipeLibraryEnabled,setRecipeLibraryForTests} from '../src/recipe-library.ts';
import {libraryRecipes} from '../src/recipe-library-data.ts';

test('the slim library keeps only names, ingredients, steps and source links',()=>{
  assert.equal(libraryRecipes.length,106);
  for(const r of libraryRecipes){
    assert.deepEqual(Object.keys(r).sort(),['cuisine','ingredients','name','servings','source','steps']);
    assert.deepEqual(Object.keys(r.source).sort(),['channel','title','url']);
    assert.ok(r.steps.length&&r.ingredients.length&&r.source.url.startsWith('https://'));
  }
});

test('the library is on by default and can be switched off',t=>{
  const saved=process.env.PIMI_RECIPE_LIBRARY;t.after(()=>{if(saved===undefined)delete process.env.PIMI_RECIPE_LIBRARY;else process.env.PIMI_RECIPE_LIBRARY=saved;setRecipeLibraryForTests(undefined);});
  setRecipeLibraryForTests(undefined);delete process.env.PIMI_RECIPE_LIBRARY;
  assert.equal(recipeLibraryEnabled(),true);assert.deepEqual(findLibraryRecipes(['Paneer Butter Masala']).map(m=>m.recipe.name),['Paneer Butter Masala']);
  for(const value of ['off','0','false','NO']){process.env.PIMI_RECIPE_LIBRARY=value;assert.equal(recipeLibraryEnabled(),false);assert.deepEqual(findLibraryRecipes(['Paneer Butter Masala']),[]);}
});

test('dish names match regardless of spacing, order, case and small spelling differences',t=>{
  setRecipeLibraryForTests(libraryRecipes);t.after(()=>setRecipeLibraryForTests(undefined));
  const names=(q:string)=>findLibraryRecipes([q]).map(m=>m.recipe.name);
  assert.deepEqual(names('buttermasala paneer'),['Paneer Butter Masala']);
  assert.deepEqual(names('butter masala PANEER'),['Paneer Butter Masala']);
  assert.deepEqual(names('Chicken biryani'),['Chicken Biryani']);
  assert.deepEqual(names('aloo parantha'),['Aloo Paratha']);
  assert.deepEqual(names('veg pulav'),['Veg Pulao']);
  assert.equal(names('biryani').length,3);
  assert.deepEqual(names('instant noodles from a packet'),[]);
});

test('a library recipe becomes a numbered, attributed dish draft operation',()=>{
  const recipe=libraryRecipes.find(r=>r.name==='Paneer Butter Masala')!,op=libraryDishOperation(recipe);
  assert.equal(op.complete,true);assert.deepEqual(op.references,[recipe.source.url]);
  assert.match(op.method,/^1\. /);assert.equal(op.method.split('\n').length,recipe.steps.length);
  assert.equal(op.ingredients.length,recipe.ingredients.length);
});
