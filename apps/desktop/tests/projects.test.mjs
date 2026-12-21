import test from 'node:test';
import assert from 'node:assert/strict';
import {attachVideos,changeProject,projectList,songTitle} from '../electron/projects.mjs';

test('v1 song survives switching, independent copies and restart',()=>{
  const old={revision:4,title:'冬',text:'雪',video:{path:'/local'},profiles:[{secret:'private'}],review:{lines:[1]}};
  const fresh=changeProject(old,'new');
  assert.equal(fresh.video,null);
  assert.equal(fresh.songs[0].profiles,undefined);
  assert.equal(JSON.stringify(projectList(fresh)).includes('private'),false);
  const original=changeProject(JSON.parse(JSON.stringify(fresh)),'open','default');
  assert.equal(original.text,'雪');
  const copy=changeProject(original,'copy');
  copy.review.lines.push(2);
  assert.deepEqual(changeProject(copy,'open','default').review.lines,[1]);
  assert.throws(()=>changeProject(copy,'open','missing'));
});
test('song titles preserve Japanese names',()=>{
  assert.equal(songTitle('春_夜【Official MV】.mp4'),'春 夜');
});

test('batch import keeps order and requires an empty project',()=>{
  const batch=attachVideos({title:'',text:'',profiles:[],revision:0},[{name:'春.mp4'},{name:'夏.mov'}]);
  const list=projectList(batch);
  assert.deepEqual(list.map(p=>p.title),['春','夏']);
  assert.equal(changeProject(batch,'open',list[1].id).video.name,'夏.mov');
  assert.throws(()=>attachVideos(batch,[{name:'a'},{name:'b'}]));
});
