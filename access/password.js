'use strict';
// Code d'accès de l'espace équipe : seule son empreinte (scrypt + sel) est conservée, jamais le code.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const KEY_LENGTH = 64;
const PARAMS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MIN_LENGTH = 8;
const MAX_LENGTH = 128;

const derive = (code, salt) => new Promise((resolve, reject) =>
    crypto.scrypt(String(code), salt, KEY_LENGTH, PARAMS, (e, key) => (e ? reject(e) : resolve(key))));

async function hashCode(code) {
    const salt = crypto.randomBytes(16);
    return { v: 1, salt: salt.toString('base64'), hash: (await derive(code, salt)).toString('base64') };
}

async function verifyCode(code, record) {
    if (!record?.salt || !record?.hash) return false;
    const expected = Buffer.from(record.hash, 'base64');
    const given = await derive(code, Buffer.from(record.salt, 'base64'));
    return expected.length === given.length && crypto.timingSafeEqual(given, expected);
}

async function saveCode(file, code) {
    const length = String(code || '').length;
    if (length < MIN_LENGTH) throw new Error(`Le code doit contenir au moins ${MIN_LENGTH} caractères.`);
    if (length > MAX_LENGTH) throw new Error(`Le code est limité à ${MAX_LENGTH} caractères.`);
    const record = await hashCode(code);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(record, null, 2));
    fs.renameSync(`${file}.tmp`, file);
}

// Lecture avec cache : un changement de code est pris en compte sans redémarrer le serveur
function createCodeReader(file) {
    let cache = { stamp: null, record: null };
    return () => {
        try {
            const stat = fs.statSync(file);
            const stamp = `${stat.mtimeMs}:${stat.size}`;
            if (stamp !== cache.stamp) {
                const record = JSON.parse(fs.readFileSync(file, 'utf-8'));
                cache = { stamp, record: record?.salt && record?.hash ? record : null };
            }
        } catch (e) {
            cache = { stamp: null, record: null }; // absent ou illisible : personne n'entre
        }
        return cache.record;
    };
}

module.exports = { hashCode, verifyCode, saveCode, createCodeReader, MIN_LENGTH, MAX_LENGTH };
