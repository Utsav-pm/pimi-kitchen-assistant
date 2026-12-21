import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CloudSecrets} from '../src/cloud-secrets.ts';
const credential={getAccessToken:async()=>({access_token:'fixture',expires_in:3600})};
test('numeric project aliases normalize to the approved parent only after exact secret readback',async()=>{
  const paths:string[]=[];const vault=new CloudSecrets(credential,async(url,options)=>{paths.push(String(url));
    if(options?.method==='POST')return Response.json({name:'projects/123456789/secrets/test-access/versions/7'});
    return Response.json({payload:{data:Buffer.from('fixture-value').toString('base64')}});
  });
  assert.equal(await vault.add('projects/test-project/secrets/test-access','fixture-value'),'projects/test-project/secrets/test-access/versions/7');
  assert.ok(paths[1].includes('projects/test-project/secrets/test-access/versions/7:access'));
});
test('secret alias handling rejects another secret, named project, unpinned version or different readback',async()=>{
  for(const name of ['projects/123/secrets/other/versions/7','projects/other-project/secrets/test-access/versions/7','projects/123/secrets/test-access/versions/latest']){
    const vault=new CloudSecrets(credential,async()=>Response.json({name}));await assert.rejects(vault.add('projects/test-project/secrets/test-access','fixture'));
  }
  const vault=new CloudSecrets(credential,async(_u,o)=>o?.method==='POST'?Response.json({name:'projects/123/secrets/test-access/versions/7'}):Response.json({payload:{data:Buffer.from('wrong').toString('base64')}}));
  await assert.rejects(vault.add('projects/test-project/secrets/test-access','fixture'));
});
