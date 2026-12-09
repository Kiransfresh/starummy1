
import test from 'node:test'
import assert from 'node:assert/strict'
import {calculate101Penalty, calculateFirstCardPenalty, finalize101Score, scorePracticeRound} from '../src/game/rummyRules.js'
import {harness} from './helpers/splitHarness.mjs'
const cards = (s,prefix) => s.split(' ').map((r,i)=>({id:prefix+i,rank:r.slice(0,-1),suit:r.at(-1),value:999}))
const raw94 = () => cards('AS AS KS JS AH KD 2C 3D 4S 5H 6C 6D 8H','raw')
const pureOnly = () => cards('JS QS KS 2C 4C 7C 9C 2D 4D 7D 9D 2H 4H','pure')
const low = (points) => cards('2S 3S 4S 7H 8H 9H KS KD KC QS QD QC '+points+'D','low'+points)
const valid = () => cards('2S 3S 4S 5S 7H 8H 9H KS KD KC QS QD QC','winner')
const wild = {id:'indicator',rank:'10',suit:'H'}

test('scores unprotected cards, applies the cap before cumulative totals, and protects one pure life',()=>{
  assert.equal(raw94().reduce((s,c)=>s+(Number(c.rank)||10),0),94)
  assert.equal(calculate101Penalty(raw94(),wild),80)
  assert.equal(calculate101Penalty(pureOnly(),wild),50)
  assert.equal(calculate101Penalty(low(5),wild),5)
  assert.equal(calculate101Penalty(low(6),wild),6)
  assert.deepEqual(finalize101Score(65,'normal_loss',{hand:raw94(),wildJoker:wild}),
    {result:'normal_loss',previousScore:65,roundScore:80,totalScore:145,eliminated:true})
  assert.equal(finalize101Score(95,'normal_loss',{hand:low(5),wildJoker:wild}).eliminated,false)
  assert.equal(finalize101Score(95,'normal_loss',{hand:low(6),wildJoker:wild}).eliminated,true)
})
function open(h) {
  h.game.turnIndex=0
  h.game.wildJoker=wild
  h.game.handsByPlayerId.p0=[...valid(),{id:'finish',rank:'A',suit:'D'}]
  h.game.drawnPlayerIds.add('p0')
  const roundNumber=h.game.roundNumber
  assert.equal(h.action(0,'begin_declare',{roundNumber,cardId:'finish'}).ok,true)
  assert.equal(h.action(0,'confirm_declaration',{roundNumber}).valid,true)
  return roundNumber
}
for(const [hand,prior,points,out] of [[raw94,65,80,true],[()=>low(5),95,5,false],[()=>low(6),95,6,true]]) {
  test('private room finalizes '+prior+' + '+points+' once and reconnect reads the frozen scorecard',()=>{
    const h=harness(2)
    h.game.handsByPlayerId.p1=hand()
    h.game.scoresByPlayerId.p1=prior
    const roundNumber=open(h)
    const result=h.action(1,'submit_round_score',{roundNumber,points:0,totalScore:0,hand:valid()})
    assert.equal(result.ok,true)
    assert.equal(result.roundResult.roundScore,points)
    assert.equal(result.roundResult.totalScore,prior+points)
    assert.equal(result.roundResult.eliminated,out)
    assert.equal(h.action(1,'submit_round_score',{roundNumber}),result)
    assert.equal(h.game.scoresByPlayerId.p1,prior+points)
    assert.equal(h.game.roundHistory.length,1)
    const final=h.api.buildSnapshot(h.game,'p1').roundHistory[0]
    assert.equal(final.players.find(p=>p.playerId==='p0').roundScore,0)
    assert.equal(final.players.find(p=>p.playerId==='p1').status,out?'ELIMINATED':'ACTIVE')
    assert.equal(final.players.find(p=>p.playerId==='p1').totalScore,prior+points)
    if(!out) {
      h.api.dealRound(h.game)
      assert.equal(h.action(1,'submit_round_score',{roundNumber}),result)
      assert.equal(h.game.scoresByPlayerId.p1,100)
      assert.equal(h.game.roundHistory[0],final)
    }
  })
}
test('six-seat room keeps playing after one wrong show, pays both fixed drops once, and times out remaining hands normally',()=>{
  const h=harness(6), game=h.game
  game.turnIndex=0
  game.wildJoker=wild
  game.handsByPlayerId.p0=[...raw94(),{id:'wrong-finish',rank:'A',suit:'D'}]
  game.handsByPlayerId.p1=raw94()
  game.handsByPlayerId.p2=raw94()
  game.handsByPlayerId.p3=low(5)
  game.handsByPlayerId.p4=low(6)
  game.handsByPlayerId.p5=raw94()
  game.drawnPlayerIds.add('p0')
  const roundNumber=game.roundNumber
  h.action(0,'begin_declare',{roundNumber,cardId:'wrong-finish'})
  const wrong=h.action(0,'confirm_declaration',{roundNumber})
  assert.equal(wrong.penalty,80)
  assert.equal(game.state,'playing')
  assert.equal(h.action(0,'confirm_declaration',{roundNumber}),wrong)
  assert.equal(game.turnIndex,1)
  const first=h.action(1,'drop_game',{roundNumber})
  assert.equal(first.penalty,20)
  assert.equal(h.action(1,'drop_game',{roundNumber}),first)
  game.turnIndex=2
  game.drawnPlayerIds.add('p2')
  const middle=h.action(2,'drop_game',{roundNumber})
  assert.equal(middle.penalty,40)
  assert.equal(h.action(2,'drop_game',{roundNumber}),middle)
  game.turnIndex=5
  game.handsByPlayerId.p5=[...valid(),{id:'winner-finish',rank:'A',suit:'D'}]
  h.action(5,'begin_declare',{roundNumber,cardId:'winner-finish'})
  h.action(5,'confirm_declaration',{roundNumber})
  h.setNow(game.scoreWindowEndsAt+1)
  h.api.finalizeScoreWindow('1234')
  assert.equal(JSON.stringify(game.roundHistory[0].players.map(p=>[p.result,p.roundScore])),JSON.stringify([
    ['wrong_show',80],['first_drop',20],['middle_drop',40],['normal_loss',5],['normal_loss',6],['win',0],
  ]))
  h.api.finalizeScoreWindow('1234')
  assert.equal(game.roundHistory.length,1)
})
test('practice backend validates real cards and uses the same normal points, ignores user-supplied scores, preserves Point 5',()=>{
  const h=harness(2)
  const payload = {
    sessionId:"practice-"+"1".repeat(48), roundNumber:1, winnerPlayerId:'w', reason:'valid_declaration', wildJoker:wild,
    players:[{playerId:'w',hand:valid(),previousScore:0,action:'none'},
      {playerId:'l',hand:raw94(),previousScore:0,action:'none',roundScore:0}],
  }
  const first=h.action(0,'score_practice_round',payload)
  assert.equal(first.ok,true)
  assert.equal(first.players[1].totalScore,80)
  assert.deepEqual(h.action(1,"score_practice_round",{...payload,players:[]}).players,first.players)
  const wrongPrevious = { ...payload, roundNumber:2, players:[payload.players[0],{...payload.players[1],previousScore:65}] }
  assert.equal(h.action(1,"score_practice_round",wrongPrevious).ok,false)
  const following = { ...wrongPrevious, players:[payload.players[0],{...payload.players[1],previousScore:80}] }
  assert.equal(h.action(1,"score_practice_round",following).players[1].totalScore,160)
  assert.equal(h.action(0,'score_practice_round',{...payload,sessionId:"practice-"+"2".repeat(48),players:[payload.players[0],
    {...payload.players[1],hand:[...raw94().slice(0,12),valid()[0]]}]}).ok,false)
  const special=scorePracticeRound({...payload,reason:'first_card_declaration'})
  assert.equal(special[1].roundScore,calculateFirstCardPenalty(raw94(),wild))
})

test('missing authoritative cards stall finalization without any partial score or 80-point fallback',()=>{
  const h=harness(3)
  h.game.handsByPlayerId.p1=low(5)
  const missing=h.game.handsByPlayerId.p2
  h.game.handsByPlayerId.p2=[]
  const round=open(h)
  const response=h.action(1,'submit_round_score',{roundNumber:round})
  assert.equal(response.ok,false)
  h.setNow(h.game.scoreWindowEndsAt+1)
  h.api.finalizeScoreWindow('1234')
  assert.notEqual(h.game.lastFinalizedRoundNumber,round)
  assert.equal(h.game.roundHistory.length,0)
  assert.equal(h.game.scoresByPlayerId.p1,0)
  assert.equal(h.game.scoresByPlayerId.p2,0)
  h.game.handsByPlayerId.p2=missing
  h.api.finalizeScoreWindow('1234')
  assert.equal(h.game.lastFinalizedRoundNumber,round)
  assert.equal(h.game.roundHistory[0].players.find(p=>p.playerId==='p1').roundScore,5)
})
test('a declaration interrupted by loss of connection does not become a wrong show',()=>{
  const h=harness(3)
  h.game.turnIndex=0
  h.game.handsByPlayerId.p0=[...raw94(),{id:'finish',rank:'A',suit:'D'}]
  h.action(0,'begin_declare',{roundNumber:1,cardId:'finish'})
  h.game.players[0].connected=false
  h.game.declarationInterrupted=true
  h.setNow(h.game.scoreWindowEndsAt+1)
  h.api.finalizeScoreWindow('1234')
  assert.equal(h.game.state,'playing')
  assert.equal(h.game.scoresByPlayerId.p0,0)
  assert.equal(h.game.droppedPlayerIds.has('p0'),false)
})

test('practice mirrors manual room grouping and an undeclared ready hand; Point 5 is unchanged',()=>{
  const h=harness(2)
  const winner=cards('2S 3S 4S 5S 7H 8H 9H KS KD KC QS QD QC','w')
  const ready=cards('2C 3C 4C 5C 7D 8D 9D JS JD JC AS AD AC','r')
  const partial=cards('2C 3C 4C 7D 8D 9D JS JD JC AS AD AC 5H','p')
  const groups=[partial.slice(0,3).map(c=>c.id),partial.slice(3,6).map(c=>c.id)]
  const input={roundNumber:1,reason:'valid_declaration',winnerPlayerId:'w',wildJoker:wild,
    players:[{playerId:'w',hand:winner,previousScore:0,action:'none'},{playerId:'l',hand:partial,groupIds:groups,previousScore:0,action:'none'}]}
  const p1=h.action(0,'score_practice_round',{...input,sessionId:'practice-'+'d'.repeat(48)})
  assert.equal(p1.players[1].roundScore,65)
  assert.equal(p1.players[1].breakdown.groups.length,2)
  const p2=scorePracticeRound({...input,players:[input.players[0],{...input.players[1],hand:ready,groupIds:[],previousScore:99}]})
  assert.equal(p2[1].roundScore,2)
  assert.equal(p2[1].totalScore,101)
  assert.equal(p2[1].eliminated,true)
  assert.equal(scorePracticeRound({...input,reason:'first_card_declaration'})[1].roundScore,calculateFirstCardPenalty(partial,wild))
  assert.throws(()=>scorePracticeRound({...input,players:[input.players[0],{...input.players[1],groupIds:[...groups,groups[0]]}]}),/at most once/)
  const badGroups=[groups[0],partial.slice(6,9).map(c=>c.id)]
  assert.equal(scorePracticeRound({...input,players:[input.players[0],{...input.players[1],groupIds:badGroups} ]})[1].breakdown.groups.length,1)
})


test('Point 5 only lets the round opener declare 13 original cards; remains separate from normal scoring',()=>{
  const h=harness(3), g=h.game
  g.firstTurnPlayerId='p0'; g.turnIndex=0
  g.wildJoker={id:'wild',rank:'7',suit:'D'}
  g.handsByPlayerId.p0=valid()
  g.handsByPlayerId.p1=cards('AS 2H 3D 4S 5H 6D 8S 9H 10D JC QH KD 7C','noMeld')
  g.handsByPlayerId.p2=cards('2C 3C 4C 9D 10D JD JS JC JH AS AD AC 5S','melded')
  const roundNumber=g.roundNumber
  assert.equal(h.api.buildSnapshot(g,'p0').firstCardDeclarationAvailable,true)
  assert.equal(h.api.buildSnapshot(g,'p1').firstCardDeclarationAvailable,false)
  assert.equal(h.action(1,'begin_declare',{roundNumber,firstCard:true}).ok,false)
  g.drawnPlayerIds.add('p0')
  assert.equal(h.action(0,'begin_declare',{roundNumber,firstCard:true}).ok,false)
  g.drawnPlayerIds.clear()
  assert.equal(h.action(0,'begin_declare',{roundNumber,firstCard:true,cardId:valid()[0].id}).ok,false)
  const practice=scorePracticeRound({roundNumber:1,reason:'first_card_declaration',winnerPlayerId:'p0',wildJoker:g.wildJoker,
    players:['p0','p1','p2'].map(playerId=>({playerId,hand:g.handsByPlayerId[playerId],previousScore:0,action:'none'}))})
  assert.deepEqual(practice.map(p=>p.roundScore),[0,36.5,5])
  const before=JSON.stringify([g.deck,g.discardPile,g.handsByPlayerId])
  const opened=h.action(0,'begin_declare',{roundNumber,firstCard:true})
  assert.equal(opened.firstCardDeclaration,true)
  assert.equal(JSON.stringify([g.deck,g.discardPile,g.handsByPlayerId]),before)
  assert.equal(h.action(0,'begin_declare',{roundNumber,firstCard:true}),opened)
  assert.equal(h.action(1,'begin_declare',{roundNumber,firstCard:true}).ok,false)
  const one=h.action(1,'submit_round_score',{roundNumber,groupIds:[]})
  assert.equal(one.roundResult.roundScore,36.5)
  assert.equal(one.roundResult.breakdown.rule,'first_card_no_meld')
  const two=h.action(2,'submit_round_score',{roundNumber,groupIds:[]})
  assert.equal(two.roundResult.roundScore,5)
  assert.equal(g.roundHistory[0].reason,'first_card_declaration')
  assert.equal(g.roundHistory[0].players.find(p=>p.playerId==='p0').roundScore,0)
})
