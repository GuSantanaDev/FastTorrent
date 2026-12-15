// Constantes do protocolo BitTorrent (BEP 3, BEP 10, BEP 9, BEP 11)
export const BLOCK_SIZE = 16384;            // 16 KiB — tamanho padrão de bloco de requisição
export const METADATA_PIECE_SIZE = 16384;   // 16 KiB — metadados via ut_metadata
export const PROTOCOL = 'BitTorrent protocol';
export const MAX_MESSAGE = 2 * 1024 * 1024; // limite de segurança para mensagens recebidas
export const EXTENDED_ID = 20;
export const HANDSHAKE_LEN = 68;

export const MSG = {
  CHOKE: 0,
  UNCHOKE: 1,
  INTERESTED: 2,
  NOT_INTERESTED: 3,
  HAVE: 4,
  BITFIELD: 5,
  REQUEST: 6,
  PIECE: 7,
  CANCEL: 8,
  PORT: 9,
  EXTENDED: 20,
};
