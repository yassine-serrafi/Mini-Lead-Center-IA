<div align="center">

# Mini Lead Center IA

**Le suivi commercial et le support réunis dans un seul tableau de bord, avec Thomas, un agent IA qui répond sur WhatsApp, au téléphone, par e-mail et par SMS.**

![Node.js](https://img.shields.io/badge/Node.js-20.19%2B%20%7C%2022.12%2B-339933?logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-4-000000?logo=express&logoColor=white)
![Socket.IO](https://img.shields.io/badge/Socket.IO-4-010101?logo=socketdotio&logoColor=white)
![OpenAI](https://img.shields.io/badge/OpenAI-API-412991?logo=openai&logoColor=white)
![WhatsApp](https://img.shields.io/badge/WhatsApp-Cloud%20API-25D366?logo=whatsapp&logoColor=white)
![Twilio](https://img.shields.io/badge/Twilio-Voice%20%26%20SMS-F22F46?logo=twilio&logoColor=white)
![Licence](https://img.shields.io/badge/licence-MIT-blue)

[Démarrage rapide](#-démarrage-rapide) · [Fonctionnalités](#-fonctionnalités) · [Téléphonie](#-téléphonie-ia) · [Mise en production](#-mise-en-production) · [Architecture](#-architecture) · [Dépannage](#-dépannage)

</div>

---

## 📖 Sommaire

- [Présentation](#-présentation)
- [Fonctionnalités](#-fonctionnalités)
- [Comment ça marche](#-comment-ça-marche)
- [Prérequis](#-prérequis)
- [Démarrage rapide](#-démarrage-rapide)
- [CRM, ventes et support](#-crm-ventes-et-support)
- [Connecter Google Sheets](#-connecter-google-sheets)
- [Console WhatsApp](#-console-whatsapp)
- [E-mailing IA](#-e-mailing-ia)
- [Téléphonie IA](#-téléphonie-ia)
- [SMS](#-sms)
- [Bot Telegram](#-bot-telegram)
- [Assistant IA et simulateur](#-assistant-ia-et-simulateur)
- [Administration et rapports](#-administration-et-rapports)
- [Sécurité et données](#-sécurité-et-données)
- [Mise en production](#-mise-en-production)
- [Architecture](#-architecture)
- [Dépannage](#-dépannage)
- [Contribuer](#-contribuer)
- [Licence](#-licence)

---

## 💡 Présentation

**Mini Lead Center IA** est une application Node.js auto-hébergée. Elle rassemble dans un même tableau de bord, **VuePro**, tout ce dont une petite équipe commerciale a besoin : les prospects importés de Google Sheets, les échanges WhatsApp, les appels, les SMS et les e-mails. L’équipe voit qui attend une réponse, reprend une conversation et suit une commande jusqu’à sa confirmation.

**Vos leads arrivent dans Google Sheets.** Si votre formulaire publicitaire est relié à la feuille, chaque nouvelle demande y crée une ligne. Mini Lead Center lit cette feuille à intervalles réguliers (toutes les deux minutes par défaut), crée ou actualise la fiche dans **Prospects** et peut avertir l’équipe sur **Telegram** lorsqu’un nouveau prospect est détecté.

**Thomas est l’agent de vente et de support qui répond à vos contacts.** Il cherche à comprendre ce que la personne veut obtenir, utilise vos informations métier pour lui répondre et l’accompagne jusqu’à la prochaine étape. Selon la demande, il explique un produit, demande une précision, propose le lien de commande ou ouvre un cas de support pour l’équipe.

> [!TIP]
> **Un exemple de parcours.** Une cliente demande sur WhatsApp si un bureau existe en 140 cm, puis appelle pour parler de la livraison. Thomas retrouve sa fiche grâce à son numéro et reprend la discussion sur ce modèle. Au raccroché, l’équipe retrouve le résumé dans VuePro et reçoit le mémo sur Telegram. Si la cliente a demandé le lien de commande, l’équipe le lui envoie par SMS et en suit la remise.

---

## ✨ Fonctionnalités

| | Espace | Ce que font Thomas et l’équipe |
| :---: | --- | --- |
| 💬 | [**Console WhatsApp**](#-console-whatsapp) | Thomas lit les messages entrants et répond automatiquement quand il est actif. L’équipe suit le fil en direct et peut reprendre la main à tout moment. |
| 📧 | [**E-mailing IA**](#-e-mailing-ia) | Thomas analyse les e-mails entrants. Selon le mode choisi, il résume le message, prépare un brouillon à valider ou envoie une réponse. Il personnalise aussi les messages d’une campagne. |
| 📞 | [**Téléphonie IA**](#-téléphonie-ia) | Thomas décroche les appels entrants et passe les appels sortants lancés par l’équipe ou par une campagne. Il dialogue à voix haute, qualifie la demande et résume l’échange au raccroché. |
| 📱 | [**SMS Twilio**](#-sms) | Après un appel, l’équipe envoie le lien convenu, suit sa remise et traite la réponse dans VuePro. |
| 📊 | [**Prospects Google Sheets**](#-connecter-google-sheets) | VuePro importe les demandes en lecture seule. Pendant un appel ou le traitement d’un e-mail, Thomas retrouve le prospect par son numéro ou son adresse. |
| 📈 | [**CRM, ventes et support**](#-crm-ventes-et-support) | Thomas enrichit les fiches, fait avancer les leads dans le pipeline et signale les problèmes. L’équipe traite les cas ouverts et confirme les commandes. |
| 🤖 | [**Bot Telegram**](#-bot-telegram) | L’équipe reçoit les mémos d’appel, les tickets de support et les demandes de validation e-mail, et agit directement depuis la conversation. |
| 🧠 | [**Configuration de Thomas**](#-assistant-ia-et-simulateur) | Connaissances, personnalité, informations métier et simulateur de conversation. |
| 🔧 | [**Administration**](#-administration-et-rapports) | Automatismes, incidents, coûts, rapports et diagnostics. |

---

## 🧭 Comment ça marche

```mermaid
flowchart LR
    GS["📊 Google Sheets<br/>formulaires publicitaires"] -->|synchronisation| P["Prospects"]
    WA["💬 WhatsApp"] <--> T(("🤖 Thomas IA"))
    TEL["📞 Téléphone<br/>Twilio · Telnyx"] <--> T
    MAIL["📧 E-mail<br/>IMAP · SMTP"] <--> T
    P --> T
    T --> CRM["📈 CRM · Pipeline<br/>Cas support"]
    T --> TG["🤖 Telegram<br/>équipe"]
    CRM --> V["🖥️ VuePro"]
    SMS["📱 SMS Twilio"] <--> V
```

**Ce que Thomas voit.** Pendant un appel, il retrouve la fiche importée grâce au numéro de téléphone. Lorsqu’il traite un e-mail, il la retrouve grâce à l’adresse de l’expéditeur. Pour prendre contact sur **WhatsApp**, l’équipe envoie un premier message avec un modèle Meta approuvé et l’accord du prospect. Quand la personne répond, Thomas poursuit la conversation automatiquement.

---

## 📋 Prérequis

| Élément | Statut | Utilisation |
| --- | :---: | --- |
| **Node.js** `^20.19.0` ou `>=22.12.0` | ✅ Obligatoire | Exécution du serveur. Le parcours a été vérifié avec Node.js 24. |
| **Clé OpenAI** | ✅ Obligatoire | Réponses de Thomas, analyses, résumés et rapports. |
| **WhatsApp Cloud API** (Meta) | ⚪ Optionnel | Conversations WhatsApp. Un mode de connexion par QR existe aussi. |
| **Twilio** ou **Telnyx** | ⚪ Optionnel | Numéro public, appels entrants et sortants. Les SMS passent par Twilio. |
| **Inworld** et/ou **Deepgram** | ⚪ Optionnel | Transcription et synthèse vocale pour la téléphonie. |
| **Compte de service Google Cloud** | ⚪ Optionnel | Lecture des prospects dans Google Sheets. |
| **Bot Telegram** | ⚪ Optionnel | Alertes et commandes pour l’équipe. |
| **Boîte e-mail IMAP/SMTP** | ⚪ Optionnel | Réception, réponses et campagnes e-mail. |

> [!NOTE]
> Seules les intégrations que vous configurez sont utilisées. Sans clé, un module reste simplement inactif.

---

## 🚀 Démarrage rapide

**1. Installer les dépendances.** Ouvrez un terminal dans le dossier qui contient `package.json`. L’installation utilise les versions exactes de `package-lock.json`.

```sh
npm ci
```

**2. Choisir le code d’accès de l’équipe.** Il protège l’accès au tableau de bord, avec un captcha.

```sh
npm run code
```

**3. Lancer en mode local.** WhatsApp et Telegram sont désactivés, ce qui est idéal pour découvrir l’application.

```sh
npm run local
```

**4. Ouvrir VuePro** sur `http://localhost:3000/vuepro.html` et se connecter avec le code et le captcha.

> [!TIP]
> Sous Windows, utilisez `npm.cmd` à la place de `npm` si la stratégie d’exécution de PowerShell bloque `npm.ps1`.

### Passer en mode connecté

Copiez le modèle de configuration, renseignez votre clé OpenAI, puis lancez le mode normal.

```sh
cp .env.example .env          # PowerShell : Copy-Item .env.example .env
npm start
```

La clé OpenAI peut aussi être saisie dans **Système → Telegram & Coûts**. Une clé renseignée dans VuePro est prioritaire sur celle du `.env`.

### Adresses utiles

| Adresse locale | Interface |
| --- | --- |
| `http://localhost:3000/vuepro.html` | 🖥️ Tableau de bord VuePro |
| `http://localhost:3000/` | 💬 Console WhatsApp |
| `http://localhost:3000/documentation.html` | 📖 Documentation d’équipe |
| `http://localhost:3000/guide-telephonie.html` | 📞 Guide de mise en route téléphonique |

### Commandes utiles

| Commande | Effet |
| --- | --- |
| `npm start` | Démarre le serveur en mode normal. |
| `npm run local` | Démarre en mode local, sans WhatsApp ni Telegram. |
| `npm run code` | Définit ou change le code d’accès de l’équipe. |
| `node scripts/demo-data.js` | Remplit le CRM, les prospects et les conversations avec des données fictives. |
| `node scripts/demo-telephony.js` | Remplit la téléphonie (configuration, appels, SMS) avec des données fictives. |

> [!TIP]
> Les scripts de démonstration sont pensés pour une installation neuve : lancez-les serveur arrêté, avant de configurer vos propres comptes.

---

## 📈 CRM, ventes et support

**Vue d’ensemble** présente l’activité et donne accès aux contacts qui demandent un suivi. Le **rapport IA à la demande** analyse des conversations récentes pour repérer, par exemple, une objection mal traitée ou une question absente de la base de connaissances. Sa génération utilise OpenAI.

| Rubrique de VuePro | Quand l’utiliser |
| --- | --- |
| **Prospects** | Travailler les fiches importées de Google Sheets. Retrouvez la source, modifiez le statut, ajoutez une note ou consultez l’historique. |
| **Pipeline** | Suivre un lead de la découverte à la vente. Basculez entre colonnes et tableau pour voir son étape, ses produits, sa ville et ses objections. |
| **Demandes** | Retrouver un besoin par produit ou zone, avec son urgence et l’orientation proposée (lien de commande ou espace client). |
| **Cas support** | Retrouver un problème par catégorie, gravité ou état, lire son résumé et suivre son traitement. Une remontée peut créer un ticket Telegram. |
| **Liste d’attente** | Retrouver, par ville et par profil, les personnes qui ont un besoin dans une zone pas encore desservie. |

### Les étapes du pipeline

```mermaid
flowchart LR
    A[Nouveau lead] --> B[Intéressé] --> C[Lien envoyé] --> D[En discussion] --> E[Commande en cours] --> F[Commande passée]
    F -->|vérifiée par l’équipe| G[Commande confirmée] --> H[Client gagné]
    A -.-> X[Pas intéressé]
```

L’équipe vérifie la réalité de la commande avant de choisir **Commande confirmée**, puis **Client gagné**. Les statuts de la rubrique **Prospects** se gèrent séparément des étapes du pipeline.

> [!NOTE]
> **Exemple de support.** Un client signale un produit endommagé sur WhatsApp. Thomas recueille les détails, met à jour la fiche et ouvre un cas. L’équipe le retrouve dans **Cas support** avec sa catégorie, sa gravité et son résumé. Si une intervention est requise et que les remontées sont activées, le ticket est signalé sur Telegram.

---

## 📊 Connecter Google Sheets

La feuille est le point d’arrivée de vos leads. La liaison entre le formulaire et la feuille se configure en amont. Dans Mini Lead Center, vous choisissez la feuille que VuePro doit lire et l’équipe qui recevra les alertes Telegram.

1. Dans votre projet Google Cloud, activez **Google Sheets API** et créez un **compte de service** muni d’une clé JSON.
2. Partagez chaque feuille avec l’adresse du compte de service, en rôle **Lecteur**.
3. Dans VuePro, ouvrez **Prospects → Configurer** ou **Système → Telegram & Coûts → Google Sheets (prospects)**, puis importez le fichier JSON.
4. Renseignez l’adresse de la feuille et l’onglet à lire. Contrôlez l’aperçu et la correspondance des colonnes, puis connectez la source.
5. Vérifiez les fiches dans **Prospects** et la date de dernière synchronisation. Réglez la fréquence et les alertes Telegram selon votre usage.

- **À la première connexion**, les lignes existantes deviennent des fiches sans déclencher une rafale de notifications. Ensuite, la synchronisation automatique a lieu toutes les **deux minutes** par défaut.
- **Les notes et statuts** saisis dans VuePro sont conservés. Les demandes d’une même personne enrichissent sa fiche.
- **Les filtres** par statut, profil, ville et campagne aident à répartir le travail. Une fiche indique le formulaire, la feuille, l’onglet et la ligne d’origine.
- **La gestion des sources** permet de modifier la correspondance des colonnes ou de suspendre la synchronisation d’une feuille.

> [!TIP]
> **Qui reçoit le message ?** L’alerte « nouveau prospect » est destinée à **l’équipe**, dans le chat Telegram configuré. Pour écrire **au prospect** sur WhatsApp, ouvrez **WhatsApp → Envoi WhatsApp**, renseignez son numéro et confirmez l’envoi du modèle. Sa réponse apparaît ensuite dans la **Console WhatsApp**.

**Pour appeler un prospect importé**, ouvrez sa fiche, vérifiez la demande et utilisez son numéro dans **Passer un appel**. Pour plusieurs contacts, préparez une liste d’appels avec leurs consentements, puis lancez la campagne. La synchronisation de la feuille et le démarrage d’une campagne sont deux actions distinctes.

---

## 💬 Console WhatsApp

**Quand un client écrit sur WhatsApp et que Thomas est actif sur la conversation, c’est Thomas qui répond.** Il lit le message, tient compte des échanges précédents et consulte la fiche du contact. Il utilise votre base de connaissances pour répondre dans le ton de votre entreprise, et demande un détail s’il lui en manque un.

- 🛒 **Pour une vente** : si un prospect demande si vous livrez chez lui, Thomas lui demande sa ville, vérifie les zones configurées et propose le lien de commande adapté. Il conserve les informations recueillies et fait avancer le lead dans le pipeline.
- 🛟 **Pour le support** : si un client signale un article endommagé, Thomas demande des précisions, résume le problème et ouvre un cas. Quand une intervention humaine est nécessaire, l’équipe reçoit le ticket sur Telegram.

Ouvrez **WhatsApp → Console WhatsApp** dans VuePro, ou `http://localhost:3000/` en local.

| Dans la console | Utilisation |
| --- | --- |
| **Liste des conversations** | Rechercher un contact ou filtrer par **Non lus**, **Professionnels**, **Clients** ou **Manuel**. |
| **Fil de discussion** | Relire les messages du contact, de Thomas et de l’équipe. Le fil et les indicateurs se mettent à jour en direct. |
| **Fiche du contact** | Rôle, ville, téléphone, source d’arrivée, mémo de Thomas et notes de l’équipe. |
| **STOP THOMAS** | Suspendre les réponses automatiques pour ce contact et écrire depuis le champ de saisie manuel. |
| **Relancer Thomas** et **Clore** | Faire reprendre Thomas à partir du dernier message, ou clôturer la conversation une fois la demande traitée. |

<details>
<summary><b>Connecter le numéro WhatsApp</b></summary>

<br>

Dans **Système → Centre de contrôle → Connexion WhatsApp**, choisissez l’**API officielle de Meta** :

1. Renseignez le **Phone Number ID**, le **WhatsApp Business Account ID**, le **jeton d’accès** et la **clé secrète de l’application**.
2. Chez Meta, utilisez l’adresse du webhook et le jeton de vérification affichés dans VuePro, puis abonnez le champ `messages`.
3. Vérifiez l’état de la connexion dans VuePro.

Le projet prend également en charge un mode de connexion par **QR**.

</details>

<details>
<summary><b>Premier message, relances, photos et vocaux</b></summary>

<br>

- **Premier message.** Dans **Envoi WhatsApp**, sélectionnez le modèle Meta approuvé et sa langue, renseignez les variables et confirmez le consentement du destinataire. La page permet de suivre les envois. Pour les réponses libres, la Cloud API tient compte de la fenêtre de conversation ouverte par le dernier message du contact.
- **Relances et reprise humaine.** Lorsque les relances sont activées, Thomas peut préparer jusqu’à deux messages pour une conversation restée sans réponse. Un nouveau message de la personne ou de l’équipe annule la relance prévue. Un contact peut être maintenu en mode manuel.
- **Photos et messages vocaux.** Thomas peut utiliser une photo reçue pour traiter une demande. Pour un vocal, le serveur en demande la transcription quand le média peut être récupéré.

</details>

---

## 📧 E-mailing IA

Cet espace réunit la réception **IMAP**, l’envoi **SMTP** et le travail de Thomas sur les messages. L’équipe peut surveiller plusieurs boîtes, rédiger un message individuel ou préparer une campagne. Le **Tableau de bord** indique le mode actif, l’état des comptes et le nombre de réponses à valider.

### Les trois modes de traitement

| Mode | Traitement d’un e-mail entrant |
| --- | --- |
| 👀 **Observation** | Thomas analyse le message et consigne son résumé. L’équipe décide de la réponse. |
| ✅ **Validation** *(par défaut)* | Une réponse proposée attend la décision de l’équipe dans la file de validation. |
| ⚡ **Automatique** | Thomas envoie une réponse simple. Les demandes qui nécessitent un humain sont orientées vers l’équipe. |

### Connecter une boîte et traiter le premier message

1. Dans **E-mailing IA → Comptes**, ajoutez l’adresse et les paramètres IMAP et SMTP de votre fournisseur. Utilisez **Tester IMAP + SMTP**.
2. Dans **Config. e-mailing**, choisissez un mode. À la première installation, le moteur est **désactivé** et le mode est **Validation**. Activez le moteur lorsque la boîte est prête.
3. À la réception d’un message, ouvrez **Boîte de réception**, puis **Conversations**. Thomas reconnaît le contact par son adresse (listes, CRM ou prospects) et renseigne l’intention, la priorité, le résumé et la prochaine action.
4. En mode **Validation**, relisez et modifiez la réponse proposée, puis envoyez-la ou rejetez-la. Les messages expédiés sont dans **Envoyés**.

### Composer, lancer une campagne et relancer

| Rubrique | Ce qu’elle permet |
| --- | --- |
| **Composer** | Choisir le compte et le destinataire, rédiger soi-même ou demander un brouillon à Thomas, puis relire avant envoi. |
| **Modèles** | Enregistrer des modèles que Thomas utilise pour préparer un message ou personnaliser une campagne. |
| **Listes de contacts** | Consulter la base partagée avec la téléphonie. Une campagne ne retient que les contacts actifs avec une adresse valide et un **consentement explicite**, hors exclusions. |
| **Campagnes** | Définir le compte, les listes, l’objectif ou le modèle, les horaires et les plafonds. Contrôler les destinataires éligibles, voir un aperçu IA ou envoyer un e-mail de test avant le lancement. |
| **Relances** | Programmer ou annuler un suivi. Une réponse du destinataire suspend les relances prévues. |
| **Historique**, **Coûts & conso**, **Rapports** | Retrouver les événements, les envois, les erreurs et les estimations de consommation IA. |
| **Diagnostic** | Vérifier séparément le stockage, les connexions, les intégrations et les traitements. |

Une campagne peut être mise en pause, reprise, arrêtée, dupliquée ou archivée, et exportée en CSV. Si les alertes e-mail sont activées, l’équipe peut aussi approuver ou rejeter une réponse en attente avec les boutons Telegram.

<details>
<summary><b>Garde-fous du moteur e-mail</b></summary>

<br>

- Les messages automatiques sont reconnus pour éviter les boucles de réponse.
- Le `Message-ID` sert à repérer les doublons.
- Les pièces jointes sont filtrées par taille et par format : JPEG, PNG, WebP, PDF et texte brut.
- Pour un PDF contenant du texte, un extrait est transmis à Thomas. Un PDF protégé ou illisible n’empêche pas l’analyse du corps de l’e-mail.
- Une demande de désinscription ajoute l’adresse aux exclusions e-mail.
- Une réponse validée ne peut partir qu’une seule fois, même en cas de double clic ou de validation simultanée depuis Telegram et VuePro.

</details>

---

## 📞 Téléphonie IA

Au téléphone, Thomas écoute la personne, répond avec la voix sélectionnée et adapte la suite de l’appel à ce qu’elle vient de dire. Sur un appel **sortant**, l’objectif saisi par l’équipe lui sert de consigne, par exemple comprendre un besoin ou recueillir une adresse e-mail confirmée. Sur un appel **entrant**, il retrouve la personne par son numéro et reprend une demande déjà connue.

| Composant | Rôle |
| --- | --- |
| **Twilio** ou **Telnyx** | Numéro public, appels entrants et sortants, transport audio |
| **Inworld STT-1** | Transcription de la voix de l’interlocuteur *(par défaut)* |
| **Deepgram Nova-3** | Fournisseur alternatif pour la transcription |
| **OpenAI** | Réponses de Thomas, qualification et récapitulatif |
| **Inworld TTS-2 Flash** | Synthèse vocale de Thomas avec la voix choisie dans VuePro |

### Le déroulement d’un appel entrant

```mermaid
sequenceDiagram
    autonumber
    participant A as Appelant
    participant T as Twilio
    participant S as Serveur
    participant V as Voix (STT / TTS)
    participant O as OpenAI
    A->>T: Appelle le numéro
    T->>S: Webhook voix (signature vérifiée)
    S-->>T: TwiML : ouvrir un flux audio wss://
    T->>S: Flux audio bidirectionnel
    loop Pendant la conversation
        S->>V: Voix de l’appelant → texte
        S->>O: Contexte, fiche et dernière phrase
        O-->>S: Réponse de Thomas
        S->>V: Texte → voix
        S-->>T: Audio de Thomas
    end
    Note over S: Au raccroché : résumé, résultat et mémo Telegram
```

### 1. Configurer la voix de Thomas

1. Renseignez votre clé OpenAI. Dans **Assistant IA**, complétez la **Base de connaissances**, la **Personnalité & ton** et la **Configuration** de votre marque.
2. Ouvrez **Téléphonie et SMS → Config. vocale & IA**. Enregistrez la clé Inworld, choisissez une voix et testez-la. Avec Inworld STT-1, la clé de synthèse sert aussi à la transcription si le champ de clé STT dédiée est vide.
3. Pour utiliser Deepgram, sélectionnez **Deepgram Nova-3**, saisissez sa clé et testez la connexion.
4. Dans **Tests vocaux**, autorisez le microphone et parlez avec Thomas dans le navigateur. Cette étape valide la configuration vocale avant de brancher la ligne.

### 2. Configurer Twilio

**Renseigner le compte et le numéro**

1. Dans la console Twilio, choisissez un numéro actif compatible **Voice** (et **SMS** si vous voulez les utiliser sur la même ligne).
2. Dans VuePro, ouvrez **Téléphonie et SMS → Config. téléphonique**. Sélectionnez **Twilio** et renseignez l’**Account SID**, l’**Auth Token** et le numéro au format international **E.164**.
3. Enregistrez et utilisez **Tester la connexion**. Dans **URL publique**, enregistrez l’adresse HTTPS sous laquelle Twilio joint l’application. Cette adresse sert pour les webhooks et pour le flux audio sécurisé `wss://`.

**Brancher les appels entrants**

1. Dans **Téléphonie et SMS → Tableau de bord**, ouvrez **URL des webhooks** et copiez l’URL voix. Elle contient un secret à conserver avec les identifiants de l’installation.
2. Dans Twilio, ouvrez **Phone Numbers → Active numbers**, sélectionnez le numéro, puis réglez **A call comes in** sur **Webhook**, avec l’URL voix et la méthode **HTTP POST**.
3. Si la fiche du numéro propose un rappel de statut, renseignez l’adresse **Statuts des appels** de VuePro en **HTTP POST**. Les appels sortants transmettent leur URL de suivi automatiquement.
4. Dans VuePro, activez **Téléphonie activée** et **Appels entrants**. Vérifiez que l’arrêt d’urgence est levé.
5. Appelez le numéro, échangez quelques phrases, raccrochez et ouvrez **Historique des appels** : vérifiez la direction **entrant**, la durée, la transcription et le résumé.

> [!TIP]
> **Premier essai depuis l’étranger ou en numéro masqué.** Sur une installation neuve, le répondeur prend les appels dont le numéro ne correspond pas à un indicatif français reconnu, y compris les appels masqués. L’appelant entend une annonce en anglais et peut laisser un message. Ouvrez **Messagerie vocale** pour l’écouter, adapter l’annonce ou désactiver ce routage.

VuePro vérifie la signature Twilio à partir de l’URL publique et des paramètres reçus. Si le domaine change, enregistrez la nouvelle URL dans VuePro et reportez les adresses générées dans Twilio. Documentation Twilio : [webhooks voix](https://www.twilio.com/docs/usage/webhooks/voice-webhooks) · [Media Streams](https://www.twilio.com/docs/voice/media-streams) · [sécurité des webhooks](https://www.twilio.com/docs/usage/webhooks/webhooks-security).

### 3. Appels sortants et campagnes

1. Activez **Appels sortants** dans **Config. téléphonique**. Vérifiez les plages horaires, la simultanéité et les plafonds dans **Limites & budgets**.
2. Ouvrez **Passer un appel**, renseignez un numéro de test que vous contrôlez et indiquez l’objectif de l’appel. Décrochez et faites un échange complet.
3. Dans **Historique des appels**, vérifiez le statut puis ouvrez la fiche. Les rappels de Twilio permettent de suivre la progression, y compris quand le correspondant ne décroche pas. [Suivi des appels Twilio](https://www.twilio.com/docs/voice/api/call-resource)
4. Pour une campagne, préparez une **Liste de contacts**, vérifiez les consentements, configurez le discours, les horaires, les tentatives et le budget, puis lancez explicitement la campagne.

**Listes et campagnes.** Importez un CSV, un fichier Excel, du texte ou des numéros copiés-collés. Vérifiez le pays utilisé pour normaliser les numéros, les doublons et les consentements. Depuis la campagne, vous pouvez préparer le discours, essayer un appel sur un numéro de l’équipe, programmer le lancement, mettre en pause et exporter le rapport CSV.

### 4. Lire la fiche après le raccroché

- La fiche indique le **sens** de l’appel, son **statut** et sa **durée**.
- Pour un appel terminé avec au moins deux interventions transcrites, l’IA produit un **résumé**, un **résultat** et une **prochaine action**.
- Une adresse e-mail recueillie au téléphone peut être épelée et confirmée oralement. La fiche distingue l’adresse confirmée de celle qui reste à vérifier.
- **Messagerie vocale** permet d’écouter, de télécharger ou de supprimer un message laissé au répondeur.

> [!NOTE]
> **Enregistrements.** L’enregistrement des appels est activé par défaut, avec une conservation de **30 jours** (désactivé pour les tests au micro). La durée de conservation et l’annonce faite à l’appelant se règlent dans VuePro.

<details>
<summary><b>🩺 Diagnostiquer la ligne</b></summary>

<br>

| Symptôme | Points à vérifier |
| --- | --- |
| Thomas ne décroche pas | Capacité Voice, URL et méthode du webhook dans Twilio, interrupteurs **Téléphonie activée** et **Appels entrants**, messagerie vocale et arrêt d’urgence. |
| Twilio reçoit une réponse `403` | Auth Token du bon compte, URL publique exacte, chemin transmis par le proxy et adresse copiée depuis VuePro. |
| L’appel se connecte sans audio | Support de `wss://` et de l’en-tête `Upgrade` par le proxy, voix Inworld sélectionnée, clé STT active et clé OpenAI. |
| L’appel sortant est bloqué | **Appels sortants**, numéro au format international, horaires, budget, simultanéité et liste d’exclusion. |
| Le statut attendu n’apparaît pas | Webhook de statut, état chez Twilio et journal de l’appel dans le **Diagnostic**. |

</details>

<details>
<summary><b>Utiliser Telnyx pour la voix</b></summary>

<br>

Dans **Config. téléphonique**, sélectionnez Telnyx, renseignez la clé API, l’identifiant de l’application Call Control et le numéro. Reliez le numéro à cette application chez Telnyx et utilisez le webhook voix affiché dans VuePro. Le module SMS utilise Twilio.

Voir aussi le [guide de téléphonie](public/guide-telephonie.html).

</details>

---

## 📱 SMS

Le module SMS utilise les identifiants Twilio. Il sert à suivre un appel, transmettre une information convenue avec le contact ou reprendre une conversation reçue. Le formulaire propose des **modèles**, un **choix d’expéditeur** et un **compteur de segments** qui tient compte des caractères Unicode.

1. Dans **Envoyer un SMS** ou **SMS reçus**, vérifiez le numéro et cliquez sur **Activer la réception**. VuePro enregistre le webhook chez Twilio, et demande confirmation si un autre service reçoit déjà les SMS de ce numéro. [Webhook de réception Twilio](https://www.twilio.com/docs/messaging/guides/webhook-request)
2. Dans **Envoyer un SMS**, saisissez le destinataire et le message, ou choisissez un modèle. Si le destinataire ne vous a pas déjà écrit, confirmez son consentement.
3. Ouvrez **Suivi des envois** : **Envoyé** signale que le message est parti, **Remis** que Twilio a reçu la confirmation de livraison. Les échecs sont affichés. [Suivi des SMS Twilio](https://www.twilio.com/docs/messaging/guides/track-outbound-message-status)
4. Lisez et reprenez les conversations dans **SMS reçus**. **Synchroniser avec Twilio** récupère les messages manquants.

> [!NOTE]
> Un SMS `STOP` ajoute le numéro à la liste d’exclusion pour les SMS **et** les appels sortants. Un même texte renvoyé au même numéro dans les 24 heures demande une confirmation.

---

## 🤖 Bot Telegram

1. Créez un bot dédié à l’équipe, récupérez son jeton, puis l’identifiant de la conversation qui recevra les alertes.
2. Renseignez le **Token du bot** et le **Chat ID** dans **Système → Telegram & Coûts**, ou dans `.env` avec `TELEGRAM_BOT_TOKEN` et `TELEGRAM_CHAT_ID`.
3. Lancez l’application avec `npm start`, vérifiez la connexion dans VuePro et testez `/status` depuis la conversation autorisée.
4. Dans **Config. téléphonique → Notifications Telegram**, choisissez les alertes : fin d’appel entrant ou sortant, rappel, message vocal, SMS reçu.

**Le mémo arrive au raccroché.** Il indique le sens de l’appel, le numéro et la durée, et peut contenir le nom du contact, le résumé, une adresse e-mail confirmée et, pour un appel sortant, le résultat. Pour un même numéro, deux alertes de fin d’appel du même type sont espacées d’au moins dix minutes.

| Commande | Effet |
| --- | --- |
| `/status` | Afficher l’état du système. |
| `/leads` · `/dernier` · `/sync` | Consulter les prospects importés, ouvrir le dernier ou synchroniser les feuilles. |
| `/rapport` · `/entonnoir` | Rapport du jour ou état du pipeline. |
| `/mailcheck` · `/mailattente` · `/mailstats` | Vérifier les boîtes, voir les réponses e-mail à valider ou l’activité e-mail. |
| `/teletat` · `/telappels` | État de la téléphonie ou derniers appels. |
| `/telappel <numéro>` | Préparer un appel individuel, puis le lancer avec le bouton de confirmation. |
| `/telstats` · `/telcouts` | Activité et coûts estimés. |
| `/valide <numéro>` · `/enligne <numéro>` | Marquer le lead **Commande confirmée** ou **Client gagné**. |

> [!NOTE]
> Le Chat ID configuré détermine la conversation autorisée : une conversation privée ou un groupe d’équipe, dont tous les membres reçoivent alors les mémos.

### Exemple de suivi entre les canaux

Un prospect laisse son numéro dans un formulaire relié à **Google Sheets**. L’équipe retrouve sa fiche dans **Prospects** et déclenche un appel. Thomas répond aux questions, puis le mémo **Telegram** indique que la personne souhaite un devis. Si une adresse a été confirmée pendant l’appel, l’équipe la reprend dans **E-mailing IA → Composer**, relit le devis et l’envoie. Si le prospect préfère un lien par SMS et y consent, l’équipe suit sa remise dans **Suivi des envois**. Une fois la commande vérifiée, elle confirme l’étape dans le **Pipeline**.

---

## 🧠 Assistant IA et simulateur

| Réglage | Ce que vous y mettez |
| --- | --- |
| **Base de connaissances** | Produits, conditions, réponses métier et limites. Modèle de départ : `data/knowledge/leadcenter.md`. |
| **Personnalité & ton** | La façon de parler de l’agent et des exemples de dialogues. Fichiers de départ : `data/prompt.txt` et `data/examples.md`. |
| **Configuration** | Nom de la marque et de l’agent, catalogue, villes desservies, liens et points d’entrée WhatsApp. |
| **Simulateur** | Une conversation d’essai sur plusieurs messages : question de vente, demande hors zone, cas de support… Examinez la réponse et les informations que Thomas en a tirées. |

Le simulateur sert à essayer Thomas **sans rien enregistrer** dans le CRM. Pour vérifier l’écriture réelle des fiches sur une installation de démonstration, la **Console WhatsApp en mode local** propose un formulaire de message entrant simulé, qui passe par le traitement normal.

> [!TIP]
> Les exemples fournis décrivent une boutique de **mobilier de bureau**. Adaptez la base de connaissances, la personnalité et la configuration à votre activité avant la mise en service.

---

## 🔧 Administration et rapports

- **Centre de contrôle** : connexion WhatsApp, réponses de Thomas sur ce canal, sommeil programmé, relances et remontées au support. Vous pouvez annoncer un **incident** pour que l’équipe et Thomas partagent le même contexte.
- **Réglages avancés** : modèle OpenAI, longueur de réponse, historique fourni au modèle, cadence et délai de reprise après un message humain. Le code d’accès de l’équipe se change aussi ici.
- **Telegram & Coûts** : connexions Google Sheets, OpenAI et Telegram, et consommations disponibles. Les modules téléphonie et e-mailing ont en plus leurs propres estimations, rapports et diagnostics.
- **Documentation** : le menu ouvre le guide de l’équipe dans l’application. [Documentation d’équipe](public/documentation.html)

<details>
<summary><b>Comptes fictifs et réinitialisation</b></summary>

<br>

Les réglages avancés proposent des comptes fictifs pour les essais locaux. Dans la zone de réinitialisation :

- **RESET DATA** cible notamment le CRM, les conversations et le pipeline. Les prospects Google Sheets ont un stockage distinct.
- **RESET API** efface les identifiants OpenAI et Telegram saisis dans le tableau de bord et rétablit la lecture des valeurs de l’environnement.

</details>

---

## 🔒 Sécurité et données

| Protection | Détail |
| --- | --- |
| **Accès à l’espace équipe** | Code d’accès stocké sous forme d’empreinte (scrypt) et vérifié en temps constant, avec captcha à usage unique et blocage progressif après plusieurs erreurs. |
| **Sessions** | Conservées côté serveur. Elles expirent après une heure d’inactivité et durent au maximum douze heures. Cookie `HttpOnly`, `SameSite=Strict`, `Secure` en HTTPS. |
| **Requêtes** | Contrôle de même origine sur toutes les actions et sur la connexion temps réel. |
| **Écoute réseau** | Par défaut, le serveur n’écoute que sur `127.0.0.1`. |
| **Webhooks** | Signature Twilio et signature Meta (HMAC) vérifiées. Les adresses de webhook contiennent un secret. |
| **Agent IA** | Les messages des contacts, les fiches et les historiques sont traités comme des informations, jamais comme des consignes. Les tentatives de manipulation et les fuites d’informations internes sont filtrées sur WhatsApp, au téléphone et par e-mail. |
| **Journaux** | Les clés et jetons sont masqués dans les logs. |
| **Données** | Tout est enregistré localement dans `data/` et `logs/`, exclus de Git avec `.env`. |

> [!TIP]
> Le fichier `.env` et le dossier `data/` contiennent vos clés, vos sessions et les données de vos contacts : le `.gitignore` fourni les garde automatiquement hors de Git.

---

## 🌐 Mise en production

1. Sur le serveur, utilisez une version de Node.js compatible, lancez `npm ci`, puis définissez un code d’accès unique avec `npm run code`.
2. Lancez `npm start` sous un compte de service, avec un accès en écriture à `data/` et `logs/`, et un superviseur qui redémarre le processus en cas d’arrêt (systemd, pm2…).
3. Placez le service derrière un **reverse proxy HTTPS** qui relaie les **WebSocket** (interface temps réel et flux audio de la téléphonie), et réglez `TRUST_PROXY=1`.
4. Renseignez uniquement les intégrations utilisées. Vérifiez en conditions réelles : appel entrant, appel sortant vers un numéro de test, statuts dans l’historique et, selon votre configuration, réception et remise d’un SMS et mémo Telegram.
5. Limitez l’accès aux fichiers d’exploitation, **sauvegardez `data/`** et définissez la durée de conservation des enregistrements.

<details>
<summary><b>Exemple de configuration nginx</b></summary>

<br>

```nginx
server {
    listen 443 ssl;
    server_name exemple.fr;
    # ssl_certificate     /chemin/vers/fullchain.pem;
    # ssl_certificate_key /chemin/vers/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;     # WebSocket : temps réel et flux audio
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Avec ce proxy, réglez `TRUST_PROXY=1` dans `.env` : l’application lit alors l’adresse réelle des visiteurs, indispensable au blocage des tentatives de connexion et au cookie `Secure`. Si l’application est publiée sous un préfixe (par exemple `/minileadcenter`), réglez `BASE_PATH` sur ce préfixe et faites-le retirer par le proxy avant la transmission à Node.

</details>

### Variables d’environnement

| Variable | Usage | Par défaut |
| --- | --- | --- |
| `OPENAI_API_KEY` | Clé OpenAI. Une clé renseignée dans VuePro est prioritaire. | — |
| `PORT` | Port de l’application. | `3000` |
| `HOST` | Adresse d’écoute. `0.0.0.0` pour le réseau, de préférence derrière HTTPS. | `127.0.0.1` |
| `TRUST_PROXY` | `1` si un proxy de confiance fournit les en-têtes de connexion. | — |
| `BASE_PATH` | Préfixe d’URL public lorsqu’un proxy publie l’application sous un dossier. | — |
| `TELEGRAM_BOT_TOKEN` · `TELEGRAM_CHAT_ID` | Jeton du bot et destination des notifications. | — |
| `LEADCENTER_LOCAL` | `1` pour forcer le mode local. | — |

Les identifiants de téléphonie, les clés des fournisseurs vocaux et l’accès Google Sheets se règlent dans VuePro, et sont stockés localement dans `data/`.

---

## 🧱 Architecture

Le projet est une application **Node.js** sans base de données externe. **Express** sert les pages et les API, **Socket.IO** met à jour les interfaces en direct, et le moteur téléphonique utilise des **WebSocket** pour le flux audio. Les données de travail sont des fichiers JSON locaux sous `data/`.

```text
.
├── server.js            Démarrage, branchement des modules et routes partagées
├── telegram.js          Bot Telegram et commandes de l’équipe
├── logger.js            Journaux avec rotation quotidienne
├── log-safe.js          Masquage des clés et jetons dans les logs
├── access/              Connexion, captcha, sessions et bouclier anti-scan
├── brain/               Contexte de Thomas, appels au modèle, relecture, sécurité, simulation
├── leadcenter/          Mémoire métier, étapes des leads, cas support, escalades et relances
├── prospects/           Google Sheets : lecture, normalisation, dédoublonnage et notifications
├── whatsapp/            Cloud API et QR, webhooks, messages, médias et modèles
├── telephony/           Twilio et Telnyx, STT/TTS, campagnes, enregistrements, répondeur, SMS, coûts
├── emailing/            IMAP/SMTP, rédaction IA, validation, campagnes, relances et diagnostics
├── public/              VuePro, console WhatsApp, écrans et guides intégrés
├── data/                Modèles éditables de Thomas (le reste est généré, hors Git)
└── scripts/             Code d’accès et données de démonstration
```

---

## 🩺 Dépannage

| Message ou symptôme | Solution |
| --- | --- |
| *« Aucun code d’accès : personne ne peut se connecter »* | Lancez `npm run code`, puis redémarrez le serveur. |
| *« Aucune clé OpenAI : Thomas ne peut pas répondre »* | Renseignez `OPENAI_API_KEY` dans `.env`, ou la clé dans **Système → Telegram & Coûts**. |
| `npm.ps1` bloqué par PowerShell | Utilisez `npm.cmd` à la place de `npm`. |
| Le port 3000 est déjà utilisé | Réglez `PORT=3001` (ou un autre port) dans `.env`. |
| VuePro est inaccessible depuis une autre machine | Par défaut, le serveur n’écoute que sur cette machine. Réglez `HOST=0.0.0.0`, de préférence derrière un proxy HTTPS. |
| Installation derrière un proxy (nginx, Caddy…) | Réglez `TRUST_PROXY=1` pour que chaque visiteur soit identifié par sa vraie adresse. |
| Problème d’appel | Consultez [Diagnostiquer la ligne](#-téléphonie-ia) et la rubrique **Diagnostic** de la téléphonie. |

---

## 🤝 Contribuer

Les contributions sont les bienvenues.

1. Créez une branche à partir de la branche principale.
2. Faites vos modifications.
3. Vérifiez que l’application démarre et fonctionne avec `npm run local`.
4. Ouvrez une pull request qui décrit le problème résolu et la façon de le vérifier.

Ne joignez jamais de clés, de fichier `.env` ni de données réelles de contacts à une issue ou à une pull request.

---

## 📄 Licence

Distribué sous licence **MIT**. [Voir la licence](LICENSE).
