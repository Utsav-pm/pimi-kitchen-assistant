// Narrow normalization of common generated first-person forms. Never apply to transcripts.
// Quoted spans and third-person phrases stay unchanged; this is not a general Hindi grammar engine.
export function feminineFirstPerson(text: string): string {
  return text.split(/("[^"]*"|“[^”]*”|‘[^’]*’|'[^']*')/g).map((part, index) => {
    if (index % 2) return part;
    return part
      .replace(/(^|[।.!?\n])(\s*(?:(?:जी|हाँ|ठीक है|अच्छा)[,،\s]*)?(?:मैं\s+)?(?:आपकी बात\s+|आपका संदेश\s+)?)समझ\s+गया(?=[\s।.!?,]|$)/g, '$1$2समझ गई')
      .replace(/(सक|रह|चाह|कर|दे|बता|समझ|जान|सुन|पढ़|भेज|रख|लिख|सोच)ता\s+हूँ/g, '$1ती हूँ')
      .replace(/रहा\s+हूँ/g, 'रही हूँ')
      .replace(/समझ\s+गया\s+हूँ/g, 'समझ गई हूँ')
      .replace(/(करूँ|बताऊँ|दूँ|रहूँ|सुनूँ|भेजूँ|रखूँ|लिखूँ|आऊँ|जाऊँ|चाहूँ|समझूँ)गा/g, '$1गी')
      .replace(/मैं\s+आपकी\s+(रसोई\s+)?सहायक\s+हूँ/g, 'मैं आपकी $1सहायिका हूँ')
      .replace(/(^|[.!?\n])(\s*(?:(?:ji|haan|okay)[,\s]*)?(?:main\s+)?)samajh\s+gaya\b/gi, '$1$2samajh gayi')
      .replace(/\bsakta\s+(hoon|hun|hu)\b/gi, 'sakti $1')
      .replace(/\braha\s+(hoon|hun|hu)\b/gi, 'rahi $1');
  }).join('');
}
