const native = (symbol, decimals = 18) => ({ symbol, decimals, type: 'native' });
const token = (symbol, address, decimals, issuer) => ({ symbol, address, decimals, issuer, type: 'token' });
export const networks = {
  ethereum: {
    id: 1, testId: 11155111, rpc: 'https://ethereum-rpc.publicnode.com', gas: 'ETH',
    assets: [native('ETH'), token('USDC','0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',6,'Circle'),
      token('USDT','0xdac17f958d2ee523a2206206994597c13d831ec7',6,'Tether')]
  },
  arbitrum: {
    id: 42161, testId: 421614, rpc: 'https://arb1.arbitrum.io/rpc', gas: 'ETH',
    assets: [native('ETH'), token('USDC','0xaf88d065e77c8cc2239327c5edb3a432268e5831',6,'Circle'),
      token('USDT0','0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9',6,'USDT0')]
  },
  base: {
    id: 8453, testId: 84532, rpc: 'https://mainnet.base.org', gas: 'ETH',
    assets: [native('ETH'), token('USDC','0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',6,'Circle'),
      token('USDT','0xfde4c96c8593536e31f229ea8f37b2ada2699bb2',6,'Base bridged')]
  },
  bsc: {
    id: 56, testId: 97, rpc: 'https://bsc-rpc.publicnode.com', forkRpc:'https://bsc-mainnet.public.blastapi.io', gas: 'BNB',
    assets: [native('BNB'), token('ETH','0x2170ed0880ac9a755fd29b2688956bd959f933f8',18,'Binance-Peg'),
      token('USDC','0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',18,'Binance-Peg'),
      token('USDT','0x55d398326f99059ff775485246999027b3197955',18,'Binance-Peg')]
  },
  solana: {
    id:'5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    testId:'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', rpc:'https://api.mainnet-beta.solana.com', gas:'SOL',
    assets:[native('SOL',9),token('USDC','EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',6,'Circle'),
      token('USDT','Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',6,'Tether')]
  }
};
export const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
