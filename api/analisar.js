const { autenticado } = require('./_auth');
const { perguntarJSON, imagensValidas, ErroClaude } = require('./_claude');

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ erro: 'Método não permitido.' });
  if (!autenticado(req)) return res.status(401).json({ erro: 'login' });

  const { prompt, imagens } = req.body || {};
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 200000) {
    return res.status(400).json({ erro: 'Pedido inválido.' });
  }
  const imgs = imagensValidas(imagens, 8);
  if (!imgs) return res.status(400).json({ erro: 'Formato de imagem não aceito. Use PNG ou JPG.' });

  try {
    const dados = await perguntarJSON(prompt, imgs);
    return res.status(200).json({ dados });
  } catch (e) {
    const status = e instanceof ErroClaude ? e.status : 502;
    return res.status(status).json({ erro: e.message || 'O Claude não conseguiu responder agora.' });
  }
};
