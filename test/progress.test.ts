import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { BotApiError } from '../src/bot.ts';
import type { BotApi, ChatAction } from '../src/bot.ts';
import { ChatProgress, completionText } from '../src/progress.ts';

function fakeBot() {
 const texts: string[] = [];const edits: {id:number;text:string}[]=[];const actions: ChatAction[]=[];
 const bot = {
  text: async (_chat:number,text:string) => {texts.push(text);return {message_id:88};},
  editText: async (_chat:number,id:number,text:string) => {edits.push({id,text});return {message_id:id};},
  action: async (_chat:number,action:ChatAction) => {actions.push(action);return true;},
 } as Pick<BotApi,'text'|'editText'|'action'>;
 return {bot,texts,edits,actions};
}
test('refreshes stage-appropriate actions and edits one lasting progress message',async(t)=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:10000});
 const f=fakeBot();const saved:number[]=[];
 const p=new ChatProgress(f.bot,5,undefined,async(id)=>{saved.push(id);});
 try {
  await p.start();assert.deepEqual(f.actions,['typing']);assert.deepEqual(saved,[88]);
  t.mock.timers.tick(2000);p.stage('Downloading photo 1 of 2…','upload_photo');await flush();
  assert.equal(f.actions.at(-1),'upload_photo');assert.match(f.edits.at(-1)!.text,/Downloading photo/);
  t.mock.timers.tick(2000);await flush();
  p.stage('Downloading and sending video 2 of 2…','upload_video');await flush();
  assert.equal(f.actions.at(-1),'upload_video');
  t.mock.timers.tick(4000);await flush();
  assert.equal(f.actions.at(-1),'upload_video');
  await p.finish('Done — sent 2 stories.');
  assert.equal(f.texts.length,1);assert.ok(f.edits.every(e=>e.id===88));
  assert.equal(f.edits.at(-1)!.text,'Done — sent 2 stories.');
  const stopped=f.actions.length;t.mock.timers.tick(20000);await flush();assert.equal(f.actions.length,stopped);
 } finally {await p.stop();t.mock.timers.reset();}
});
test('reuses a saved status message after a job retry',async()=>{
 const f=fakeBot();const p=new ChatProgress(f.bot,5,88);
 try {await p.start();await p.finish('Done.');assert.equal(f.texts.length,0);assert.equal(f.edits[0].id,88);}
 finally{await p.stop();}
});
test('status failures never reject the work and action rate limits are respected',async(t)=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:10000});
 const f=fakeBot();let attempts=0;
 f.bot.action=async()=>{attempts++;throw new BotApiError(429,20);};
 const p=new ChatProgress(f.bot,5);
 try {
  await p.start();assert.equal(attempts,1);
  for(let i=0;i<4;i++){t.mock.timers.tick(4000);await flush();}
  assert.equal(attempts,1);
  t.mock.timers.tick(4000);await flush();assert.equal(attempts,2);
 }finally{await p.stop();t.mock.timers.reset();}
 const broken=new ChatProgress({text:async()=>{throw new Error('offline');},editText:async()=>{throw new Error('offline');},action:async()=>{throw new Error('offline');}},5);
 await broken.start();await broken.finish('Failed.');await broken.stop();
});
test('stopping waits for an in-flight refresh and starts no later actions',async()=>{
 const f=fakeBot();let release!:()=>void;
 f.bot.action=async()=>{await new Promise<void>(resolve=>{release=resolve;});return true;};
 const p=new ChatProgress(f.bot,5);
 const started=p.start();await flush();
 const finished=p.finish('Done.');release();await Promise.all([started,finished]);
 assert.equal(f.edits.at(-1)!.text,'Done.');await p.stop();
});
test('completion messages distinguish sent, skipped and uncertain uploads',()=>{
 assert.equal(completionText(1,0,0),'Done — sent 1 story.');
 assert.match(completionText(2,1,1),/sent 2 stories.*1 story was skipped.*avoid duplicates/);
 assert.match(completionText(0,2,0),/^No files were sent/);
 assert.match(completionText(0,0,1),/^No additional files were sent.*may already be in this chat/);
});

test('action refresh timing accounts for network latency',async(t)=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:10000});
 const f=fakeBot();const starts:number[]=[];
 f.bot.action=async()=>{starts.push(Date.now());await new Promise<void>(resolve=>setTimeout(resolve,1200));return true;};
 const p=new ChatProgress(f.bot,5);
 try {
  const start=p.start();await flush();t.mock.timers.tick(1200);await start;
  t.mock.timers.tick(2799);await flush();assert.equal(starts.length,1);
  t.mock.timers.tick(1);await flush();assert.deepEqual(starts,[10000,14000]);
  t.mock.timers.tick(1200);await flush();await p.finish('Done.');
 }finally{await p.stop();t.mock.timers.reset();}
});
