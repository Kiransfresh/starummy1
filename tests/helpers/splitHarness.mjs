import * as sharedRoomRules from '../../src/game/rummyRules.js'
import fs from 'node:fs'
import vm from 'node:vm'
import {normalizeSplitRules,splitEligible,allocateSplitTokens,distributableTokens} from '../../server/splitRules.js'
export function harness(count = 6, fee = 0) {
  const source = fs.readFileSync('server.js','utf8').replace(/^import .*;\r?\n/gm,'')
  const events=[],timers=[],handlers=new Map()
  let connect, now=100000
  class Clock extends Date { static now(){ return now } }
  class SocketServer { on(name,fn){if(name==='connection')connect=fn} to(target){return {emit:(event,payload)=>events.push({target,event,payload})}} }
  const context=vm.createContext({express:()=>({get(){},use(){}}),publicPagesRouter:()=>()=>{},billingConfigured:()=>false,createServer:()=>({listen(){}}),Server:SocketServer,
    console:{log(){}},process:{env:{}},Date:Clock,
    setTimeout:(callback,delay)=>{const t={callback,delay};timers.push(t);return t},clearTimeout:t=>{if(t)t.cancelled=true},
    setInterval:(callback,delay)=>({callback,delay}),clearInterval(){}})
  Object.assign(context,{normalizeSplitRules,splitEligible,allocateSplitTokens,distributableTokens})
  Object.assign(context, sharedRoomRules, { ruleIsPrintedJoker: sharedRoomRules.isPrintedJoker, ruleIsJokerCard: sharedRoomRules.isJokerCard, ruleCardPoints: sharedRoomRules.getCardPoints })
  vm.runInContext(source,context)
  const api=vm.runInContext('({rooms,games,makeInitialGame,dealRound,finishRound,buildSnapshot,addPoints,ruleCardPoints,calculate101Penalty,validate101Declaration,finalizeScoreWindow,rejoinCandidates})',context)
  const players=Array.from({length:count},(_,i)=>({playerId:`p${i}`,id:`s${i}`,walletUid:`u${i}`,name:`Player ${i}`,seatIndex:i,rankOrder:i,connected:true}))
  const room={players,entryFee:fee,highCardPlayerId:'p0',initialDealerPlayerId:`p${count-1}`,tableSize:count,minPlayers:2,splitRules:normalizeSplitRules({autoPopup:false})}
  api.rooms['1234']=room
  const game=api.makeInitialGame(room,players)
  api.games['1234']=game;api.dealRound(game,false)
  const socket=id=>{const map=new Map();handlers.set(id,map);const s={id,on:(e,fn)=>map.set(e,fn),emit(){},join(){},leave(){}};connect(s);return s}
  players.forEach(p=>socket(p.id))
  const action=(i,event,payload={})=>{let result;handlers.get(players[i].id).get(event)({code:'1234',playerId:`p${i}`,...payload},r=>{result=r});return result}
  const paid=(i,payload={})=>new Promise(resolve=>handlers.get(players[i].id).get('rejoin_game')({code:'1234',playerId:`p${i}`,idToken:`u${i}`,...payload},resolve))
  const inject=wallet=>{context.wallet=wallet;vm.runInContext('loadRejoinWallet = async () => wallet',context)}
  return {api,game,players,context,events,timers,handlers,socket,action,paid,inject,setNow:v=>{now=v},get now(){return now}}
}
