import {isDeepStrictEqual} from 'node:util';
import {
  clone, completedTasksInScope, defaultFilters, moveTasksToTrash, parseDate, saveTask,
  taskEditFields, TASK_TRASH_RETENTION, uid
} from './public/model.mjs';

export const validId=value=>typeof value==='string'&&/^[-a-zA-Z0-9_]{1,80}$/.test(value);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const invalid=()=>{throw Error('Task 요청 형식이 올바르지 않습니다.');};
const unavailable=()=>Object.assign(Error('이 Task의 상태가 바뀌었습니다. 입력을 복사한 뒤 최신 Task를 열어 주세요.'),{status:409});
const sameGeneration=(task,ref)=>!!task&&(task.generation??null)===ref.generation;
const validReference=ref=>object(ref)&&validId(ref.id)&&(ref.generation===null||validId(ref.generation));
const maximumTasks=50_000;
const trashExpired=(deletedAt,now)=>deletedAt&&now-Date.parse(deletedAt)>=TASK_TRASH_RETENTION;

export function hasExpiredTrash(state,now){
  return state.planners.some(p=>trashExpired(p.deletedAt,now)||
    p.taskTrash?.some(entry=>trashExpired(entry.deletedAt,now)));
}

export function removeTaskHistory(runtime,retired){
  if(!retired.size)return;
  runtime.journal=runtime.journal.filter(entry=>
    !retired.get(entry.planner)?.has((entry.after??entry.before).task.id));
}

function retireTaskIds(planner,ids){
  // Keep only identifiers so a retried creation cannot bring back an erased task.
  planner.retiredTaskIds=[...(planner.retiredTaskIds??[]),...ids];
}

export function purgeTrash({state,runtime},now=Date.now()){
  state.planners=state.planners.filter(p=>!trashExpired(p.deletedAt,now));
  const retired=new Map();
  for(const p of state.planners){
    if(!p.taskTrash?.length)continue;
    const expired=p.taskTrash.filter(item=>trashExpired(item.deletedAt,now));
    if(!expired.length)continue;
    const ids=new Set(expired.map(item=>item.task.id));
    retired.set(p.id,ids);
    p.taskTrash=p.taskTrash.filter(item=>!ids.has(item.task.id));
    retireTaskIds(p,ids);
  }
  removeTaskHistory(runtime,retired);
}

// Old clients still save whole planners. The server owns trash and lifecycle metadata.
export function preserveTaskTrash(planner,previous,now){
  if(!Array.isArray(planner.tasks))return;
  for(const key of ['taskTrash','taskEpoch','retiredTaskIds']){
    if(previous&&Object.hasOwn(previous,key))planner[key]=clone(previous[key]);
    else delete planner[key];
  }
  const active=new Map(previous?.tasks.map(task=>[task.id,task]));
  const retained=new Set();
  for(const task of planner.tasks){
    if(!object(task))continue;
    retained.add(task.id);
    const generation=active.get(task.id)?.generation;
    if(generation)task.generation=generation;
    else delete task.generation;
  }
  const removed=[...active.values()].filter(task=>!retained.has(task.id));
  if(removed.length)moveTasksToTrash(planner,removed,now);
}

function validFieldValue(field,value){
  switch(field){
    case 'title': case 'notes': return typeof value==='string';
    case 'start': case 'due': case 'completed':
      try{return typeof value==='string'&&parseDate(value)===value;}catch{return false;}
    case 'priority': return ['상','중','하'].includes(value);
    case 'bucket': return validId(value);
    case 'projectId': case 'completedByProject': return value===null||validId(value);
    case 'labels': return Array.isArray(value)&&value.every(validId);
    case 'checklist': return Array.isArray(value)&&value.every(row=>object(row)&&
      validId(row.id)&&typeof row.text==='string'&&typeof row.done==='boolean');
    case 'showChecklist': case 'showNotes': return typeof value==='boolean';
    case 'order': return Number.isFinite(value);
    default: return false;
  }
}

function requireTaskReference(p,field,value){
  const missing=field==='bucket'&&!p.buckets.some(item=>item.id===value)?'버킷':
    field==='projectId'&&value!==null&&!p.projects.some(item=>item.id===value)?'목표':
    field==='labels'&&value.some(id=>!p.labels.some(item=>item.id===id))?'레이블':null;
  if(missing)throw Object.assign(Error(`선택한 ${missing}이 삭제되었습니다. 최신 목록에서 다시 선택하세요.`),
    {status:409,taskReferenceChanged:true});
}

function mergeTask(p,current,change,conflicts){
  const candidate=clone(current);
  if(!object(change.fields)||!Object.keys(change.fields).length)invalid();
  for(const [field,edit] of Object.entries(change.fields)){
    if(!taskEditFields.includes(field)||!object(edit)||!validFieldValue(field,edit.before)||!validFieldValue(field,edit.value))invalid();
    if(edit.choice!==undefined&&!['mine','server'].includes(edit.choice))invalid();
  }
  const {bucket,order,...fields}=change.fields;
  const moving=!!bucket&&bucket.before!==bucket.value;
  if(change.orderBucket!==undefined&&!validId(change.orderBucket))invalid();
  if(order&&!moving&&change.orderBucket!==undefined&&change.orderBucket!==current.bucket)throw unavailable();
  // A move appends in the destination. Any accompanying order refers to the old bucket.
  if(bucket)fields.bucket=bucket;
  if(order&&!moving)fields.order=order;
  for(const [field,edit] of Object.entries(fields)){
    const server=current[field]??null;
    const choice=edit.choice;
    const matches=isDeepStrictEqual(server,edit.before);
    if(!matches&&(choice!==undefined||!isDeepStrictEqual(server,edit.value))){
      conflicts.push({id:current.id,title:current.title,field,server,mine:edit.value});
      continue;
    }
    if(choice==='server')continue;
    requireTaskReference(p,field,edit.value);
    if(field==='completedByProject'&&edit.value===null)delete candidate[field];
    else candidate[field]=edit.value;
  }
  return candidate;
}

function saveChanges(p,input,now){
  const {changes,created,bucketSort}=input;
  if(!Array.isArray(changes)||changes.length>maximumTasks||!changes.length&&!created&&!bucketSort)invalid();
  const active=new Map(p.tasks.map(task=>[task.id,task]));
  const seen=new Set();
  const conflicts=[];
  const candidates=[];
  for(const change of changes){
    if(!validReference(change)||seen.has(change.id))invalid();
    seen.add(change.id);
    const current=active.get(change.id);
    if(!sameGeneration(current,change))throw unavailable();
    const candidate=mergeTask(p,current,change,conflicts);
    if(!isDeepStrictEqual(candidate,current))candidates.push(candidate);
  }
  if(conflicts.length){
    throw Object.assign(Error('같은 Task 항목이 변경되었습니다. 저장할 값을 선택하세요.'),{status:409,conflicts});
  }
  let bucket;
  if(bucketSort!==undefined){
    if(!object(bucketSort)||!validId(bucketSort.id))invalid();
    bucket=p.buckets.find(b=>b.id===bucketSort.id);
    if(!bucket||bucket.sort!==bucketSort.before&&bucket.sort!=='manual')throw unavailable();
  }
  let candidate;
  if(created!==undefined){
    const {task,epoch,copy}=object(created)?created:{};
    if(!object(task)||!validId(task.id)||!(epoch===null||validId(epoch))||typeof copy!=='boolean'||seen.has(task.id))invalid();
    if((p.taskEpoch??null)!==epoch||p.retiredTaskIds?.includes(task.id)||p.taskTrash?.some(item=>item.task.id===task.id))throw unavailable();
    const existing=active.get(task.id);
    if(existing){
      if(existing.createdAt!==task.createdAt)throw unavailable();
    }else{
      candidate={...task,generation:uid()};
      if(candidate.completedByProject!==undefined||!taskEditFields.every(field=>
        (field==='completedByProject'||field==='order')&&task[field]===undefined||validFieldValue(field,task[field])
      )||!task.title.trim())invalid();
      for(const field of ['bucket','projectId','labels'])requireTaskReference(p,field,task[field]);
    }
  }
  for(const task of candidates)saveTask(p,task,{now});
  if(candidate)saveTask(p,candidate,{now,skipCompletion:created.copy});
  if(bucket)bucket.sort='manual';
  return {changed:candidates.length+Number(!!candidate)+Number(!!bucket)};
}

function reviewedScope(scope){
  if(!object(scope)||!object(scope.filters)||typeof scope.hideClosedProjects!=='boolean'||typeof scope.showCompleted!=='boolean')invalid();
  const filters={...defaultFilters(),...scope.filters};
  if(!['all','상','중','하'].includes(filters.priority)||
    !['bucket','project'].every(key=>validId(filters[key]))||
    !Array.isArray(filters.labels)||!filters.labels.every(validId)||
    !['dueFrom','dueTo','from','to'].every(key=>typeof filters[key]==='string'&&parseDate(filters[key])===filters[key]))invalid();
  return {...scope,filters};
}

function restoreTask(p,item,now){
  const task=clone(item.task);
  if(!p.buckets.some(b=>b.id===task.bucket)){
    task.bucket=p.buckets[0].id;
    task.order=p.tasks.filter(t=>t.bucket===task.bucket).reduce((order,t)=>Math.max(order,t.order),-1)+1;
  }
  const project=p.projects.find(project=>project.id===task.projectId);
  if(!project)task.projectId=null;
  if(!project?.completed||project.completed!==task.completed||task.completedByProject!==project.id)delete task.completedByProject;
  task.labels=task.labels.filter(id=>p.labels.some(label=>label.id===id));
  task.generation=uid();
  task.updatedAt=now;
  p.tasks.push(task);
  p.taskTrash=p.taskTrash.filter(entry=>entry.id!==item.id);
}

export function applyTaskOperation(p,input,now){
  switch(input.action){
    case 'save':return saveChanges(p,input,now);
    case 'delete':{
      if(!validReference(input.task))invalid();
      const task=p.tasks.find(task=>task.id===input.task.id);
      if(!sameGeneration(task,input.task))throw unavailable();
      moveTasksToTrash(p,[task],now);
      return {changed:1};
    }
    case 'bulk':{
      if(!Array.isArray(input.tasks)||input.tasks.length>maximumTasks||!input.tasks.every(validReference))invalid();
      const reviewed=new Map(input.tasks.map(task=>[task.id,task]));
      const tasks=completedTasksInScope(p,reviewedScope(input.scope)).filter(task=>{
        const ref=reviewed.get(task.id);
        return ref&&sameGeneration(task,ref);
      });
      if(tasks.length)moveTasksToTrash(p,tasks,now);
      return {changed:tasks.length};
    }
    case 'restore':{
      if(!validId(input.entry))invalid();
      const item=p.taskTrash?.find(entry=>entry.id===input.entry);
      if(!item||p.tasks.some(task=>task.id===item.task.id)){
        throw Object.assign(Error('이미 복원되었거나 휴지통에서 삭제된 Task입니다.'),{status:409});
      }
      restoreTask(p,item,now);
      return {changed:1};
    }
    case 'empty':{
      if(!Array.isArray(input.entries)||!input.entries.every(validId))invalid();
      const reviewed=new Set(input.entries);
      const removed=p.taskTrash?.filter(item=>reviewed.has(item.id))??[];
      if(!removed.length)return {changed:0};
      p.taskTrash=p.taskTrash.filter(item=>!reviewed.has(item.id));
      const retired=new Set(removed.map(item=>item.task.id));
      retireTaskIds(p,retired);
      return {changed:removed.length,retired};
    }
    default:invalid();
  }
}
