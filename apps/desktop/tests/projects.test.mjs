// 覆盖：从视频文件名推导歌曲标题，以及批量导入视频到空项目。
// 这些测试不启动 Electron 窗口，只测 Node 侧项目模块。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import {attachVideos,songTitle} from '../electron/projects.mjs';

// 日文歌名要从文件名里剥掉下划线和【Official MV】一类后缀，正文本身保留。
test('song titles preserve Japanese names',()=>{
  assert.equal(songTitle('春_夜【Official MV】.mp4'),'春 夜');
});

// 批量导入按文件顺序生成项目；已经有内容的项目不能再被批量挂上视频。
test('batch import keeps order and requires an empty project',()=>{
  const batch=attachVideos({title:'',text:'',profiles:[],revision:0},[{name:'春.mp4'},{name:'夏.mov'}]);
  const list=[batch,...batch.songs];
  assert.deepEqual(list.map(p=>p.title),['春','夏']);
  assert.equal(batch.songs[0].video.name,'夏.mov');
  assert.throws(()=>attachVideos(batch,[{name:'a'},{name:'b'}]));
});
