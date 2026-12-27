import type {TimedWord} from '../src/types';
export function looksLikeLrc(text:string):boolean;
export function parseLrc(text:string,durationUs:number):{
  text:string;raw:string;format:'lrc';warning:string;
  cues:{startUs:number;endUs:number;surface:string;lrc:true;endMarker?:boolean;paragraphBreakBefore?:boolean;words?:TimedWord[];translation?:string}[];
};
