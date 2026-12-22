import test from 'node:test';
import assert from 'node:assert/strict';
import {attachVideos,songTitle} from '../electron/projects.mjs';

test('song titles preserve Japanese names',()=>{
  assert.equal(songTitle('春_夜【Official MV】.mp4'),'春 夜');
});

test('batch import keeps order and requires an empty project',()=>{
  const batch=attachVideos({title:'',text:'',profiles:[],revision:0},[{name:'春.mp4'},{name:'夏.mov'}]);
  const list=[batch,...batch.songs];
  assert.deepEqual(list.map(p=>p.title),['春','夏']);
  assert.equal(batch.songs[0].video.name,'夏.mov');
  assert.throws(()=>attachVideos(batch,[{name:'a'},{name:'b'}]));
});
