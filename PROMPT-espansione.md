# Prompt — Espansione senza collisioni tra famiglie (chiudi l'altra dinastia)

Copia da qui in giù e incollalo.

---

Nel sito del mio albero genealogico (contesto tecnico completo in `PROMPT-migliorie.md`
e `PROMPT-visualizzazione.md`, cartella `C:\Users\pietr\Desktop\CarotiGhelliTree`) voglio
migliorare la **vista navigabile a focus** (modalità Famiglia/Ascendenti/Discendenti).

## Il problema (con esempio concreto)

Quando allargo il ramo di una persona con la freccia **+N** (le frecce di espansione
ascendenti/discendenti gestite da `toggleBranch` / `expUp`/`expDown` in `computeView`),
i nuovi parenti che compaiono possono **intersecarsi con un'altra famiglia già visibile**.

Esempio reale (focus su "Carlo Caroti Ghelli", modalità Famiglia): se allargo gli
ascendenti di **Miranda Capobianchi**, i suoi genitori ("Capobianchi" + "(senza nome)")
vengono inseriti nella riga in alto **subito a sinistra di Carlo + Emma**, tutti e quattro
appiccicati. Ma Miranda sta più in basso, al centro (accanto a Piero), quindi il connettore
Capobianchi → Miranda scende verso il centro **attraversando i collegamenti della famiglia
Caroti Ghelli** (Carlo+Emma → i loro figli). Le due dinastie si incrociano e non si capisce
più chi discende da chi.

## Cosa voglio (comportamento tipo MyHeritage)

Come fa MyHeritage: **quando allargo la famiglia di una persona e questa sta per
intersecarsi con un'altra famiglia, invece di sovrapporsi deve CHIUDERE (comprimere)
quell'altra famiglia**, temporaneamente, per fare spazio. Così le due dinastie non si
scontrano mai: se ne vede una alla volta nella zona contesa.

Regole desiderate:

1. Espandere un ramo (su o giù) che entrerebbe in collisione con un altro ramo già
   espanso → **auto-comprimi il ramo in conflitto**, mantenendo aperto quello che ho
   appena allargato.
2. È **reversibile e mutuamente esclusivo**: se poi allargo di nuovo l'altro, si richiude
   questo. (Come scegliere quale linea seguire a ogni "biforcazione".)
3. Caso principale da coprire bene: le **due ascendenze di una stessa coppia**. Nell'
   esempio, alla coppia Piero+Miranda posso seguire l'ascendenza di Piero (Carlo+Emma…)
   OPPURE quella di Miranda (Capobianchi…), non entrambe insieme. Allargare una chiude
   l'altra. (È l'estensione dinamica della logica linea maschile/femminile già presente
   in `computeHidden`/`lineageChoice`, ma dentro la vista a focus.)
4. Vale in entrambe le direzioni: anche allargando i **discendenti** di qualcuno che si
   sovrappongono a un'altra famiglia, chiudi l'altra.
5. Facoltativo ma gradito: un piccolo avviso ("Chiuso il ramo di X per fare spazio") e/o
   un modo per capire che quel ramo è stato auto-compresso (la sua freccia torna a **+N**).

## Come rilevare la collisione (scegli tu, o proponi di meglio)

- Dopo l'espansione, ricalcola il layout e verifica se i nodi del ramo appena allargato
  finiscono, sulla stessa generazione, **adiacenti/sovrapposti** (gap orizzontale sotto una
  soglia, es. < 220px) a nodi di un'altra famiglia, oppure se il loro connettore
  **incrocia** quello di un'altra famiglia. In tal caso individua il ramo/espansione in
  conflitto e comprimilo (togli il suo `expUp`/`expDown`, o applica un `colUp`/`colDown`),
  poi ricalcola.
- In alternativa modella la cosa a livello di "biforcazioni": ogni coppia visibile ha al
  più UNA ascendenza espansa; espandere l'ascendenza di un coniuge collassa quella
  dell'altro. Questo risolve direttamente l'esempio Capobianchi vs Carlo+Emma.

## Verifica (obbligatoria prima di pubblicare)

- Riproduci il caso: focus "Carlo Caroti Ghelli", modalità Famiglia, poi espandi gli
  ascendenti di Miranda Capobianchi (I500006). Dopo la correzione, Capobianchi NON deve
  stare incollato a Carlo/Emma né il suo connettore deve attraversare la famiglia Caroti
  Ghelli: l'ascendenza di Carlo/Emma dev'essere stata auto-compressa (o comunque niente
  incrocio).
- **Genera uno screenshot della vista e mostramelo** (se lo strumento screenshot va in
  timeout: disegna la vista su un canvas dal DOM — carte + linee di `#links` — e scaricala
  come .jpg via blob download nella cartella Download, poi aprila e ispezionala).
- Controllo automatico: dopo l'espansione, nessun nodo del ramo espanso deve avere, sulla
  stessa riga, un nodo di un'altra famiglia entro ~200px; e i connettori delle due
  famiglie non devono incrociarsi.

## ⚠️ Regole critiche (sempre)

- L'anteprima scrive sul DB di PRODUZIONE: durante i test NON innescare mai `save()`
  (le modifiche di vista sono già solo localStorage; comunque non toccare i dati).
  Fai un backup di `trees/main` fuori dal repo prima di iniziare.
- Non rompere le funzioni esistenti (modalità di vista, focus, frecce +N/−, ricerca,
  editor, selezione multipla, PIN, cronologia, export, minimappa). Incrementa `?v=N` su
  css/js. Committa e pusha tu; Vercel pubblica.
- Non fermarti a una metrica: il criterio vero è che, nello screenshot, allargando una
  famiglia le altre si chiudano invece di incrociarsi.
