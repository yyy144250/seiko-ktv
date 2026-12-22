/**
 * `review-edit.mjs` 的 TypeScript 声明。`offset` 是 Unicode 码点下标，不是 UTF-16 下标。
 * 本文件不调用 `window.kana`。
 */

import type {Review} from '../src/types';
export function splitLine(review:Review,index:number,offset:number,splitUs:number,newId:string):Review;
export function mergeLine(review:Review,index:number):Review;
export function deleteLine(review:Review,index:number):Review;
