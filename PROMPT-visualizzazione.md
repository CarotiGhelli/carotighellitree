# Prompt — Rifare la visualizzazione delle famiglie in stile MyHeritage

Copia da qui in giù e incollalo in una nuova conversazione con Claude.

---

Sto lavorando al sito web del mio albero genealogico e voglio **rifare il sistema di
visualizzazione delle famiglie perché sia funzionale come quello di MyHeritage**.

## Il progetto

- **Cartella locale:** `C:\Users\pietr\Desktop\CarotiGhelliTree`
- **Stack:** HTML + CSS + JavaScript puri, nessun framework, nessun build step.
  - `index.html` — struttura pagina (usa `?v=N` su css/js per invalidare la cache: **incrementa N ad ogni modifica**)
  - `styles.css` — stile
  - `app.js` — modello dati, motore di layout, editor, sync Firestore, tutte le funzioni
  - `gedcom.js` — import/export GEDCOM 5.5.1
- **Deploy:** GitHub `CarotiGhelli/carotighellitree` → Vercel rideploya ad ogni `git push` (~30s). Puoi committare e pushare tu.
- **Database:** Firebase Firestore, progetto `carotighellitree`, documento unico `trees/main` con `{persons, families, seq, history}`. Sync realtime via `onSnapshot`, nessun login.

## Modello dati

- `person = { id, first, last, sex:'M'|'F'|'U', birth, birthPlace, death, deathPlace, deceased, notes, photo }` (foto = dataURL jpeg ~300px)
- `family = { id, husb, wife, children:[id...] }`
- ~137 persone, ~48 famiglie, 6 generazioni.

## ⚠️ REGOLE CRITICHE — rispettale sempre

1. **L'anteprima locale scrive sul database di PRODUZIONE.** Non esiste un DB di test. Durante i test **non innescare mai `save()`**: se devi verificare operazioni che salvano, intercetta la scrittura sostituendo temporaneamente `window.db.collection` con uno stub che risolve senza scrivere, poi **ricarica la pagina entro ~1s** per annullare il `save()` con debounce (1200ms) prima che scriva col db reale.
2. **Prima di iniziare, fai un backup:** leggi `trees/main` (anche via REST: `https://firestore.googleapis.com/v1/projects/carotighellitree/databases/(default)/documents/trees/main?key=<apiKey in firebase-config.js>`) e salvalo in un file **fuori dal repo** (vedi `.gitignore`).
3. Non rimuovere la protezione anti-cache-offline in `startListening()` (`snap.metadata.fromCache`) né la logica che evita di ri-seminare/sovrascrivere.
4. Testa in anteprima con verifiche funzionali (conteggio carte, posizioni, zero sovrapposizioni, zero errori in console) **prima** di pushare.
5. Le preferenze di vista sono LOCALI per dispositivo (localStorage), non condivise: mantienile tali.

## Com'è fatta ORA la visualizzazione (da riusare, non buttare)

Tutto in `app.js`, funzione **`computeLayout()`** (~riga 200). È un layout a livelli stile Sugiyama:
1. **Generazioni** (Y): longest-path dai genitori, coniugi allineati sulla stessa riga, "pull-down" per accorciare i connettori lunghi.
2. **Ordine per riga**: DFS iniziale + 12 passate di baricentro (riduzione incroci); le coppie sono **unità atomiche**; il "membro primario" (linea di sangue con più fratelli) tiene i fratelli vicini.
3. **Coordinate X**: **riserva ricorsiva di spazio** stile Reingold–Tilford (`placeUnit`), così i sottoalberi non si intrecciano; rifinitura con **PAVA** (regressione isotonica) che non diverge mai; ogni membro della coppia va dal lato dei propri genitori.
4. **Connettori**: ogni famiglia ha una **corsia** propria (binari a altezze sfalsate) per non fondersi in un'unica linea. Ritorna `segs` (segmenti) e `linksSvg`.
- `render()` disegna carte assolute in `#cards` e le linee in `#links` (SVG).
- Zoom/pan in `setupPanZoom()` (mouse + touch/pinch). `fitToScreen()`, `centerOnPerson(id)`.
- Già presenti: scelta linea maschile/femminile per coppia (comprime l'ascendenza dell'altro coniuge, `computeHidden`/`toggleLineage`), ricerca, famiglia stretta (modale `openFocus`), statistiche, cronologia, PIN, percorso di parentela, selezione multipla, export PNG, età sulle carte.

## COSA VOGLIO (comportamento tipo MyHeritage)

L'obiettivo è passare da "un unico grande diagramma statico" a una **vista focalizzata e navigabile**. In dettaglio:

1. **Persona focus + navigazione fluida.** Esiste sempre una "persona al centro". Cliccando una carta l'albero si **ri-centra su quella persona** con una **transizione animata** (pan+zoom morbidi), rendendola il nuovo focus. Doppio clic resta = famiglia stretta.

2. **Espansione/compressione per ramo con i pulsanti sui connettori** (come le frecce di MyHeritage):
   - Un pallino **sul connettore verso i genitori** di una persona: mostra/nasconde i suoi **ascendenti**.
   - Un pallino **sotto una persona/coppia**: mostra/nasconde i suoi **discendenti**.
   - Di default si vede il focus con **poche generazioni** attorno (es. 2 su, 2 giù); il resto è compresso e si espande a richiesta. Le carte con rami nascosti mostrano un indicatore "＋" con il conteggio (es. "+3").

3. **Layout ricalcolato solo sul sottoinsieme visibile**, con **animazione delle posizioni** quando si espande/comprime o si cambia focus (le carte scivolano, non "saltano").

4. **Card più ricche e interattive** (stile MyHeritage): foto grande, nome, anni ed età, luogo; al passaggio del mouse una piccola barra di azioni rapide (apri scheda, aggiungi parente, imposta come focus, espandi rami). Evidenzia la **linea diretta** dal focus verso l'antenato/discendente sotto il cursore.

5. **Modalità di vista selezionabili** da una toolbar dedicata:
   - **Famiglia** (default, focus + parenti vicini, come sopra),
   - **Ascendenti** (pedigree/ventaglio verso l'alto dal focus),
   - **Discendenti** (albero verso il basso dal focus),
   - **Tutto l'albero** (l'attuale vista completa, come fallback).
   Lo stato (focus, vista, rami espansi) è una preferenza **locale** in localStorage.

6. **Minimappa** in un angolo e controlli zoom/adatta sempre visibili; comportamento touch impeccabile su telefono.

## Come procedere

- Rifattorizza in modo **incrementale e non distruttivo**: introduci un livello di "vista" (focus, insieme visibile, rami espansi) SOPRA il `computeLayout()` esistente, riusandone il motore per posizionare solo il sottoinsieme scelto. Non riscrivere da zero il posizionamento (funziona ed è testato).
- Aggiungi l'**animazione** interpolando le posizioni tra due layout (transizione CSS `transform` sulle carte o requestAnimationFrame), gestendo entrate/uscite delle carte.
- Mantieni funzionanti TUTTE le funzioni già presenti elencate sopra.
- Lavora in autonomia: implementa, **verifica nell'anteprima locale** (senza mai salvare sui dati reali), poi **committa e pusha tu** così Vercel pubblica. Ricordati di incrementare `?v=N`.

Se qualcosa è ambiguo, scegli la soluzione più vicina al comportamento di MyHeritage e spiega brevemente la scelta.
