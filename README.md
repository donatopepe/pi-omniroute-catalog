# pi-omniroute-catalog

Estensione per [pi](https://github.com/earendil-works/pi-coding-agent): registra uno o più server OmniRoute come provider e carica i modelli da `/v1/models`.

## Installazione

```sh
cp extensions/omniroute-catalog* ~/.pi/agent/extensions/
cp -n omniroute.example.json ~/.pi/agent/omniroute.json
```

Imposta `baseUrl` e `apiKey` in `~/.pi/agent/omniroute.json`, poi esegui `/reload` in pi.

## Comandi

`/omniroute-refresh [server]`: ricarica i cataloghi di tutti i server abilitati, o di uno solo.
