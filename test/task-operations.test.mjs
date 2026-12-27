import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {
  day, defaultFilters, newProject, newTask, removeBucket, removeLabel, removeProject,
  taskReference, TASK_TRASH_RETENTION
} from '../public/model.mjs';
import {purgeTrash} from '../task-operations.mjs';

const base=fileURLToPath(new URL('../',import.meta.url));

async function fixture(t){
  const listener=net.createServer().listen(0,'127.0.0.1');
  await once(listener,'listening');
  const {port}=listener.address();
  await new Promise(resolve=>listener.close(resolve));
  const url=`http://127.0.0.1:${port}`,instance=`test-trash-${crypto.randomUUID()}`;
  const file=path.join(base,'data',instance,'store.json');
  let child;
  const stop=async()=>{
    if(!child||child.exitCode!==null||child.signalCode)return;
    const exit=once(child,'exit');
    child.kill();
    await exit;
  };
  const start=async()=>{
    child=spawn(process.execPath,['server.mjs'],{cwd:base,
      env:{...process.env,KANBAN_PORT:String(port),KANBAN_TEST_INSTANCE:instance},
      stdio:['ignore','pipe','pipe'],windowsHide:true});
    let output='';
    await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error(output||'Server startup timed out')),10_000);
      child.stdout.on('data',buffer=>{
        output+=buffer;
        if(output.includes(url)){clearTimeout(timeout);resolve();}
      });
      child.stderr.on('data',buffer=>{output+=buffer;});
      child.once('error',error=>{clearTimeout(timeout);reject(error);});
      child.once('exit',code=>{clearTimeout(timeout);reject(Error(output||`Server exited ${code}`));});
    });
  };
  t.after(async()=>{
    await stop();
    for(const dir of ['data','backups','reports']){
      await fs.rm(path.join(base,dir,instance),{recursive:true,force:true});
    }
  });
  await start();
  const req=async(route,method='GET',payload)=>{
    const res=await fetch(url+route,{method,headers:{Origin:url,'Content-Type':'application/json'},
      body:payload===undefined?undefined:JSON.stringify(payload)});
    return {status:res.status,data:await res.json()};
  };
  const workspace=async()=>(await req('/api/state')).data;
  const current=async()=>(await workspace()).state.planners[0];
  const commit=async planner=>req('/api/planner','PUT',{
    planner,version:(await workspace()).plannerVersions[planner.id]
  });
  const edit=(planner,payload)=>req('/api/tasks','POST',{planner:planner.id,...payload});
  return {start,stop,file,req,workspace,current,commit,edit};
}

const changed=(task,field,value)=>({...taskReference(task),fields:{[field]:{before:task[field]??null,value}}});
const add=(p,title,bucket=p.buckets[0].id,projectId=null)=>({...newTask(p,bucket,projectId),title});
const find=(p,task)=>p.tasks.find(t=>t.id===task.id);
const trash=(p,task)=>p.taskTrash.find(entry=>entry.task.id===task.id);

test('Task trash expires at exactly 30 days according to the server clock',()=>{
  const now=Date.parse('2026-12-27T12:00:00Z');
  const entries=[0,1].map(offset=>({id:'entry-'+offset,task:{id:'task-'+offset},
    deletedAt:new Date(now-TASK_TRASH_RETENTION+offset).toISOString()}));
  const planner={id:'planner',taskTrash:entries};
  purgeTrash({state:{planners:[planner]},runtime:{journal:[]}},now);
  assert.deepEqual(planner.taskTrash,[entries[1]]);
  assert.deepEqual(planner.retiredTaskIds,[entries[0].task.id]);
});

test('Task edits merge against current fields and recheck conflict choices atomically',async t=>{
  const {current,edit}=await fixture(t);
  const one=await current(),two=await current();
  const [a,b]=one.tasks;
  const editSession=(planner,changes)=>edit(planner,{action:'save',changes});
  const [first,second]=await Promise.all([
    editSession(one,[changed(a,'title','Edited title')]),
    editSession(two,[changed(find(two,a),'notes','Edited notes'),changed(find(two,b),'priority','하')])
  ]);
  assert.equal(first.status,200);
  assert.equal(second.status,200);
  const merged=await current();
  assert.equal(find(merged,a).title,'Edited title');
  assert.equal(find(merged,a).notes,'Edited notes');
  assert.equal(find(merged,b).priority,'하');

  const stale=changed(a,'title','My input');
  const notes=changed(find(merged,b),'notes','An unrelated pending change');
  const response=await editSession(two,[stale,notes]);
  assert.equal(response.status,409);
  assert.deepEqual(response.data.conflicts,[{id:a.id,title:'Edited title',field:'title',server:'Edited title',mine:'My input'}]);
  assert.equal(find(await current(),b).notes,find(merged,b).notes);
  assert.equal((await editSession(merged,[changed(find(merged,a),'title','New server value')])).status,200);
  stale.fields.title={before:'Edited title',value:'My input',choice:'mine'};
  const reprompt=await editSession(two,[stale,notes]);
  assert.equal(reprompt.status,409);
  assert.equal(reprompt.data.conflicts[0].server,'New server value');
  stale.fields.title={before:'New server value',value:'My input',choice:'server'};
  assert.equal((await editSession(two,[stale,notes])).status,200);
  assert.equal(find(await current(),a).title,'New server value');
  assert.equal(find(await current(),b).notes,'An unrelated pending change');
});

test('Trash persists, restores with independent fallbacks, expires on the server, and blocks stale writes',async t=>{
  const {current,workspace,commit,edit,start,stop,file,req}=await fixture(t);
  const p=await current();
  assert.equal(p.taskTrash,undefined);
  const project={...newProject(),name:'Goal to remove'},keepProject={...newProject(),name:'Goal to keep'};
  p.projects.push(project,keepProject);
  const lostBucket=p.buckets[1].id,keptBucket=p.buckets[2].id;
  const bucketFallback=add(p,'Bucket fallback',lostBucket,keepProject.id);
  const projectFallback=add(p,'Project fallback',keptBucket,project.id);
  const bothFallbacks=add(p,'Both fallbacks',lostBucket,project.id);
  const expires=add(p,'Expired task'),keep=add(p,'Still retained');
  const candidates=[bucketFallback,projectFallback,bothFallbacks,expires,keep];
  p.tasks.push(...candidates);
  bothFallbacks.labels=[p.labels[0].id];
  assert.equal((await commit(p)).status,200);
  const staleWorkspace=await workspace();
  for(const task of candidates){
    assert.equal((await edit(p,{action:'delete',task:taskReference(task)})).status,200);
  }
  const afterDelete=await current();
  assert.equal(afterDelete.taskTrash.length,5);
  assert.equal((await req('/api/state','PUT',{state:staleWorkspace.state,revision:staleWorkspace.revision})).status,409);
  for(const {task,deletedAt} of afterDelete.taskTrash){
    assert.equal(find(afterDelete,task),undefined);
    assert.ok(Math.abs(Date.now()-Date.parse(deletedAt))<30_000);
  }

  removeBucket(afterDelete,lostBucket);
  removeProject(afterDelete,project.id);
  removeLabel(afterDelete,p.labels[0].id);
  assert.equal((await commit(afterDelete)).status,200);
  await stop();
  const disk=JSON.parse(await fs.readFile(file,'utf8'));
  const onDisk=disk.state.planners[0];
  trash(onDisk,expires).deletedAt=new Date(Date.now()-TASK_TRASH_RETENTION-60_000).toISOString();
  trash(onDisk,keep).deletedAt=new Date(Date.now()-TASK_TRASH_RETENTION+86_400_000).toISOString();
  await fs.writeFile(file,JSON.stringify(disk),'utf8');
  await start();
  assert.equal((await edit(p,{action:'restore',entry:trash(onDisk,expires).id})).status,409);
  const retained=await current();
  assert.equal(retained.taskTrash.length,4);
  assert.equal(trash(retained,keep).deletedAt,trash(onDisk,keep).deletedAt);
  assert.ok(retained.retiredTaskIds.includes(expires.id));
  for(const [task,bucket,goal] of [
    [bucketFallback,p.buckets[0].id,keepProject.id],
    [projectFallback,keptBucket,null],
    [bothFallbacks,p.buckets[0].id,null]
  ]){
    const entry=trash(retained,task).id;
    assert.equal((await edit(p,{action:'restore',entry})).status,200);
    const result=find(await current(),task);
    assert.equal(result.bucket,bucket);
    assert.equal(result.projectId,goal);
    assert.equal((await edit(p,{action:'restore',entry})).status,409);
    assert.equal((await edit(p,{action:'save',changes:[changed(task,'notes','Stale editor')]})).status,409);
  }
  assert.deepEqual(find(await current(),bothFallbacks).labels,[]);
  const newer=await current();
  assert.equal((await edit(p,{action:'delete',task:taskReference(find(newer,bucketFallback))})).status,200);
  assert.equal((await edit(p,{action:'empty',entries:[trash(retained,keep).id]})).data.changed,1);
  assert.equal((await edit(p,{action:'restore',entry:trash(retained,keep).id})).status,409);
  assert.equal((await edit(p,{action:'save',changes:[],created:{task:keep,epoch:null,copy:false}})).status,409);
  assert.equal((await edit(p,{action:'save',changes:[],created:{task:add(p,'Unrelated first save'),epoch:null,copy:false}})).status,200);
  assert.deepEqual((await current()).taskTrash.map(entry=>entry.task.id),[bucketFallback.id]);
  const saved=JSON.parse(await fs.readFile(file,'utf8'));
  assert.ok(saved.runtime.journal.every(entry=>![expires.id,keep.id].includes((entry.after??entry.before).task.id)));

  const backup=(await req('/api/backup','POST',{action:'download',planner:p.id})).data;
  const result=await req('/api/backup','POST',{action:'apply',kind:'file',mode:'append',
    revision:(await workspace()).revision,backup});
  assert.equal(result.status,200);
  const copied=(await workspace()).state.planners.at(-1);
  const copiedTrash=copied.taskTrash[0];
  assert.notEqual(copiedTrash.id,trash(await current(),bucketFallback).id);
  assert.notEqual(copiedTrash.task.id,bucketFallback.id);
  assert.equal(copiedTrash.task.projectId,copied.projects[0].id);
  assert.equal((await edit(copied,{action:'restore',entry:copiedTrash.id})).status,200);
});

test('Bulk trash rechecks the reviewed completion scope and completion rules still remove active tasks',async t=>{
  const {current,commit,edit}=await fixture(t);
  const p=await current();
  const goal={...newProject(),name:'Reviewed goal',due:'2026-12-28',labelId:p.labels[0].id};
  p.projects.push(goal);
  const reviewed=add(p,'Reviewed',p.buckets[0].id,goal.id);
  const reopened=add(p,'Reopened',p.buckets[0].id,goal.id);
  const moved=add(p,'Moved',p.buckets[0].id,goal.id);
  const wrongGoal=add(p,'Wrong goal');
  const lateArrival=add(p,'New matching task',p.buckets[0].id,goal.id);
  for(const task of [reviewed,reopened,moved,wrongGoal,lateArrival])task.completed='2026-12-27';
  p.tasks.push(reviewed,reopened,moved,wrongGoal,lateArrival);
  assert.equal((await commit(p)).status,200);
  const scope={filters:{...defaultFilters(),project:goal.id,bucket:p.buckets[0].id,labels:[goal.labelId],dueFrom:goal.due},
    showCompleted:true,hideClosedProjects:false};
  assert.equal((await edit(p,{action:'save',changes:[changed(reopened,'completed',''),changed(moved,'bucket',p.buckets[1].id)]})).status,200);
  const items=[reviewed,reopened,moved,wrongGoal].map(taskReference);
  const result=await edit(p,{action:'bulk',scope,tasks:items});
  assert.equal(result.status,200);
  assert.equal(result.data.changed,1);
  const after=await current();
  assert.deepEqual(after.taskTrash.map(entry=>entry.task.id),[reviewed.id]);
  assert.ok(find(after,lateArrival));
  after.completion.action='delete';
  assert.equal((await commit(after)).status,200);
  const done=await edit(after,{action:'save',changes:[changed(find(after,reopened),'completed',day())]});
  assert.equal(done.status,200);
  assert.equal(find(done.data.planner,reopened),undefined);
  assert.equal(trash(done.data.planner,reopened).task.completed,day());
});
