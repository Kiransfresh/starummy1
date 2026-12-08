import { registerHooks } from 'node:module'
import { normalizeSplitRules } from '../../server/splitRules.js'
const rules = JSON.stringify(normalizeSplitRules({enabled:false,autoPopup:false}))
registerHooks({
  load(url, context, next) {
    if (url.endsWith('/server/rejoinWallet.js')) return {format:'module',shortCircuit:true,source:
      'export async function verifyWalletIdentity(token){if(!token?.startsWith("fixture:"))throw Error("test identity required");return token.slice(8)}; export async function requireRoomBalance(){}; export const effectiveCoins=x=>x.coins||0;'}
    if (url.endsWith('/server/prizeWallet.js')) return {format:'module',shortCircuit:true,source:
      'export const walletDb=()=>({}); export const loadPrizeRules=async()=>('+rules+'); export async function fundPool(db,x){x.assertEligible();return {state:"funded"}}; export async function settlePool(){return {settled:true}}; export async function refundUnstartedPool(){return {refunded:true}}'}
    const result = next(url,context)
    if (!url.endsWith('/Railway-Server/server.js')) return result
    let source=String(result.source)
    source=source.replace(/const (START_[A-Z_]+_MS|INITIAL_[A-Z_]+_MS) = \d+;/g,'const $1 = 12;')
      .replace('const START_COUNTDOWN_SECONDS = 3;','const START_COUNTDOWN_SECONDS = 0;')
    const location='  game.lastAction = null;'
    if(!source.includes(location)) throw Error('Fixture hook anchor missing')
    source=source.replace(location,`
      if (game.roundNumber === 1) {
        const a = game.roundParticipantPlayerIds;
        const prefix = a[0].split('-')[0];
        const deck = buildTwoDecks();
        const take = (token) => {
          const i=deck.findIndex(c=>c.rank===token.slice(0,-1)&&c.suit===token.at(-1));
          if(i<0)throw new Error('Unavailable fixture card: '+token);
          return deck.splice(i,1)[0];
        };
        const win='2S 3S 4S 5S 7H 8H 9H KS KD KC QS QD QC';
        const low=(x)=>'2S 3S 4S 7H 8H 9H KS KD KC QS QD QC '+x+'D';
        const raw='AS AS KS JS AH KD 2C 3D 4S 5H 6C 6D 8H';
        const opponent=prefix==='fifteen'?'2S 3S 4S 6H 7H 8H 9H KS KD KC KH 5D 10C':prefix==='cap'?raw:low(prefix==='eliminate'?6:5);
        const bad=prefix==='wrong';
        game.wildJoker=take('7D');
        game.handsByPlayerId[a[0]]=(bad?raw:win).split(' ').map(take);
        game.handsByPlayerId[a[1]]=(bad?win:opponent).split(' ').map(take);
        game.discardPile=[deck.pop()];
        for (const id of a.slice(2)) game.handsByPlayerId[id]=deck.splice(0,13);
        game.deck=deck;
        if(prefix==='active'||prefix==='eliminate')game.scoresByPlayerId[a[1]]=95;
      }
      `+location)
    return {...result,source}
  }
})
