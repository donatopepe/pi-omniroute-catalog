# pi-omniroute-catalog

Estensione per [pi](https://github.com/earendil-works/pi-coding-agent): registra uno o più server OmniRoute come provider e carica i modelli da `/v1/models`.

## Installazione

```sh
pi install git:github.com/donatopepe/pi-omniroute-catalog
```

Il repository è privato: serve l'accesso Git a GitHub (`gh auth login && gh auth setup-git`).

Crea `~/.pi/agent/omniroute.json` partendo da [omniroute.example.json](omniroute.example.json), imposta `baseUrl` e `apiKey`, poi esegui `/reload` in pi.

Se hai già copiato i file in `~/.pi/agent/extensions/`, rimuovi le copie `omniroute-catalog*` prima di installare.

Aggiornamento: `pi update git:github.com/donatopepe/pi-omniroute-catalog`

## Comandi

`/omniroute-refresh [server]`: ricarica i cataloghi di tutti i server abilitati, o di uno solo.
