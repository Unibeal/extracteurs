# extracteur

Extraction de liens M3U8 par navigateur headless (GitHub Actions) pour **See Cat**.

## Contenu

| Fichier | Rôle |
|---|---|
| `extracteurs.html` | Page d'extraction (catalogue, tokens, renouvellement auto) |
| `player.html` | Lecteur (écrit les demandes dans Firestore, sans Worker) |
| `.github/workflows/extract.yml` | Workflow déclenché par l'extracteur (`url` + `rid`) |
| `scripts/extract.mjs` | Script Playwright : ouvre l'embed et capture les M3U8 |
| `results/` | Résultats `<rid>.txt` (nettoyés après 2 jours) |

## Mise en place

1. Crée le dépôt `Unibeal/extracteur` (ou change le nom dans les réglages de l'extracteur) et pousse ces fichiers sur `main`.
2. **Settings → Actions → General → Workflow permissions** : *Read and write permissions*.
3. Crée un token **fine-grained** limité à ce dépôt : *Actions : Read and write* + *Contents : Read and write*.
4. Dans `extracteurs.html` → ⚙️ *Extraction par navigateur headless*, colle le token. Les autres champs sont déjà bons :
   dépôt `Unibeal/extracteur`, branche `main`, workflow `extract.yml`, dossier `results`, inputs `url` et `rid`.

## Format du résultat

`results/<rid>.txt` contient soit une URL M3U8 par ligne, soit `ERROR <message>`.
L'extracteur filtre ensuite les liens leurres (`pickBest`).

## Sans Worker

Le Player n'appelle plus de Worker Cloudflare : il écrit une demande dans Firestore (`extract_requests`),
la page `extracteurs.html` (qui doit rester ouverte) l'écoute, déclenche le workflow GitHub puis répond au Player.
