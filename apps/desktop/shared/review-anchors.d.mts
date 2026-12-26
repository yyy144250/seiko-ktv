import type {Review, ReviewLine, TimingProposal} from '../src/types';
export function fixedTime(line:ReviewLine):boolean;
export function protectedLine(line:ReviewLine):boolean;
export function editLine(line:ReviewLine, patch:Partial<ReviewLine>):ReviewLine;
export function validateAnchors(lines:ReviewLine[], duration:number, previous?:ReviewLine[]):void;
export function planRange(review:Review, firstId:string, lastId:string, duration:number):{lines:{id:string;surface:string}[];startUs:number;endUs:number}[];
export function applyTimingProposal(review:Review, proposal:TimingProposal, duration:number):Review;
