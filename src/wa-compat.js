import { proto } from '@whiskeysockets/baileys';

// O WhatsApp passou a recusar (erro 405 "Connection Failure") as conexões que se identificam
// como plataforma "WEB", que é o padrão da biblioteca. Identificando-se como "MACOS" ele aceita
// (testado: 0/4 conexões com WEB, 4/4 com MACOS). A troca é feita aqui, em tempo de execução,
// pra não depender de editar arquivos da biblioteca (que voltam ao original num npm install).
// WA_PLATFORM no panel.env permite trocar sem mexer no código, caso o WhatsApp mude de novo.

const Platform = proto.ClientPayload.UserAgent.Platform;
const wanted = process.env.WA_PLATFORM || 'MACOS';

if (wanted !== 'WEB' && Platform[wanted] !== undefined) {
  Platform.WEB = Platform[wanted];
}
