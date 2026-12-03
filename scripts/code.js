// Définit ou change le code d'accès de l'espace équipe (VuePro, console, documentation).
//   npm run code
// La saisie est masquée et seule une empreinte du code est enregistrée (data/access.json).
const path = require('path');
const readline = require('readline');
const { saveCode, MIN_LENGTH } = require('../access/password');

const FILE = path.join(__dirname, '..', 'data', 'access.json');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
rl._writeToOutput = (text) => { if (!muted) process.stdout.write(text); };

const ask = (question) => new Promise((resolve) => {
    process.stdout.write(question);
    muted = true;
    rl.question('', (answer) => {
        muted = false;
        process.stdout.write('\n');
        resolve(answer);
    });
});

(async () => {
    const code = await ask(`Nouveau code d'accès (${MIN_LENGTH} caractères minimum) : `);
    if (code !== await ask('Confirmez le code : ')) throw new Error('Les deux saisies sont différentes : rien n\'a été changé.');
    await saveCode(FILE, code);
    console.log('Code enregistré. Les sessions ouvertes avec l\'ancien code sont fermées.');
})()
    .catch((e) => { console.error(e.message); process.exitCode = 1; })
    .finally(() => rl.close());
