# Albero Genealogico — Caroti Ghelli

App web (HTML + CSS + JavaScript puri, **nessun framework, nessun build step**) per
creare, modificare e visualizzare il tuo albero genealogico, con import/export **GEDCOM**.
I dati vivono su Firebase (vedi [Accesso](#accesso) e [Salvataggio](#salvataggio)): serve
una connessione internet, non funziona offline.

## Come si apre
In locale, apri una console nella cartella del progetto ed esegui `python -m http.server`
(o un qualsiasi server statico), poi vai su `http://localhost:8000`. **Non aprire
`index.html` con un doppio clic**: da `file://` alcune funzioni del browser richieste da
Firebase non funzionano. Online, l'app è pubblicata automaticamente da Vercel ad ogni
push su GitHub.

## Cosa puoi fare
- **+ Persona**: aggiunge una nuova persona e ne apre la scheda.
- **Clic su una carta**: apre la **scheda di sola lettura** con tutti i dati (date, luoghi,
  età, genitori, fratelli, coniugi con data di matrimonio, figli, note, foto, fonte).
  I nomi dei parenti sono cliccabili; la persona resta evidenziata nell'albero e la scheda
  si chiude con **✕**, clic fuori o **Esc**. Doppio clic sulla carta = centra nell'albero.
- **Matita ✎** sulla carta o pulsante **✎ Modifica** nella scheda: apre il modulo di modifica
  (nome, cognome, sesso, date e luoghi, note, **foto**, **fonte e affidabilità**).
- Nella scheda, sezione **Relazioni**:
  - **+ Coniuge/Partner**, **+ Figlio/a**, **+ Genitori**: si può **creare una nuova persona**
    oppure **collegare una persona già esistente** (selettore con ricerca per nome; non crea
    doppioni e blocca i cicli).
  - Sulla riga di un coniuge, **+/✎ matrimonio** apre data e luogo del matrimonio.
  - **Scollega** per rimuovere una relazione (la persona non viene eliminata).
  - Clic sul nome di un parente per saltare alla sua scheda.
- **Fonte e affidabilità**: ogni persona ha un tipo di fonte (atto, albero da verificare,
  racconto familiare, ignota) con badge colorato e link opzionale. Menu **⋯ → 🔶 Da verificare**
  elenca le persone con fonte da controllare.
- **Unisci doppioni** (menu **⋯**): confronto campo per campo tra due schede e scelta dei valori
  da tenere; i collegamenti del doppione passano alla scheda mantenuta senza creare famiglie o
  figli duplicati. **⋯ → 🟰 Possibili doppioni** elenca le coppie con stesso nome e date simili.
- **Controlli di coerenza** (menu **⋯ → ⚠️ Controlli**): elenca problemi nei dati (morte prima
  della nascita, età anomale dei genitori, matrimoni sospetti, nomi mancanti) con link alle
  schede. È solo informativo e non blocca mai il salvataggio.
- **Cronologia e Annulla** (menu **⋯ → 🕐 Cronologia**, riservato agli autorizzati): elenco
  delle modifiche (data, autore, descrizione) e delle versioni salvate; pulsante **↩️ Annulla
  ultima modifica** che ripristina lo stato precedente (lo stato attuale resta recuperabile).
- **Calcolatore di parentela** (menu **⋯ → 🧮 Parentela**): scegli due persone e ottieni il grado
  di parentela in italiano (genitore, nonno, zio, cugino di 1°/2° grado, ecc.), con linea
  paterna/materna e la catena di collegamento; gestisce affinità (coniugi, suoceri, cognati).
- **Mappa, luoghi e linea del tempo** (menu **⋯ → 🗺️ Luoghi/Tempo**): grafico delle nascite e
  dei decessi per decennio, riepilogo dei luoghi per frequenza e **mappa interattiva** (Leaflet +
  OpenStreetMap). La mappa si carica **solo su richiesta** e usa la geocodifica Photon con cache
  locale: invia solo i nomi dei luoghi, mai i nomi delle persone.
- **Importa GEDCOM**: carica un file `.ged` (formato standard di MyHeritage, Ancestry, ecc.).
- **Esporta GEDCOM**: scarica l'albero in `.ged`, riapribile su altri programmi.
- **Backup / Ripristina**: salva o ricarica una copia completa in `.json`.
- **Più unioni (più coniugi/partner)**: una persona può avere più unioni, ognuna con i suoi
figli. Dalla **scheda persona** (utente autorizzato) c'è **＋ Aggiungi partner**: si sceglie il
**tipo** (matrimonio, fidanzamento, convivenza, ex coniuge) e lo **stato** (attuale / conclusa),
poi se **creare una scheda nuova** o **collegare una persona esistente**. Nasce sempre una
**nuova unione separata**: i figli delle unioni già esistenti **non si spostano**. Tipo e stato
si cambiano in ogni momento dal modulo di modifica (riga dell'unione). Nella scheda persona
compaiono come "Unione con … · tipo · stato" con i figli di quella singola unione. Nell'albero
si vedono tutte le unioni: una coppia senza figli è un semplice collegamento di coppia, senza
barra dei figli. Nella vista **Famiglia** di una persona si vedono anche le altre unioni del
suo partner, **complete dei loro figli** (es. Famiglia di Francesca → Francesca, Stefano e le
figlie di Stefano con l'altra partner). Nell'export GEDCOM ogni unione è una famiglia **FAM**.
- **Zoom** `+ / − / ⤢` (adatta), **trascina** per spostare, **rotellina** per zoomare.
- **Punto di partenza**: l'albero si apre sulla **famiglia di Giovanni Caroti**. Se ti perdi
girando per l'albero, il pulsante **🏠** in alto a sinistra (oppure **◎** in basso a destra)
ti riporta subito lì: vista standard, Giovanni Caroti al centro, con moglie e figli.
- **Svuota**: cancella tutto (fai prima un Backup!).

## Accesso
- **Consultare l'albero è libero**: chiunque abbia il link può guardarlo senza accedere.
  In questo stato il sito è in **sola lettura**: compaiono il badge **👁 Sola lettura**, la
  scheda persona (ℹ), ricerca, statistiche ed esportazioni, ma **nessun comando di
  modifica** (niente matite, niente "+ Persona", niente import/unioni/"Svuota albero").
- **Per modificarlo** serve **accedere con Google** (pulsante "Accedi con Google" in alto a
  destra), con un account nell'elenco delle persone autorizzate: oggi **solo
  `pietrocarotighelli@gmail.com`**. Anche un altro account Google, una volta entrato, resta
  in sola lettura (badge "(sola lettura)"). Per aggiungere un familiare, vedi le istruzioni
  in cima a `firestore.rules`.
- La protezione vera è nel server: le regole Firestore rifiutano **ogni** scrittura che non
  arrivi dall'account autorizzato, anche se qualcuno prova a forzare l'interfaccia.

## Salvataggio
Le modifiche sono salvate **automaticamente** su Firebase Firestore e sincronizzate in
tempo reale su tutti i dispositivi. Ad ogni salvataggio viene tenuta anche una copia di
sicurezza (fino alle ultime 20 versioni, recuperabili da **Cronologia** 🕐 → **Ripristina**).
Per un backup indipendente dal database usa comunque **Esporta GEDCOM** o **Backup**.

Le **foto** sono su Firebase Storage (non dentro al documento principale, che ha un limite
di 1 MB): l'app avvisa se l'albero si avvicina comunque a quel limite. Perché **Esporta
PNG** includa le foto serve configurare il CORS del bucket Storage (una sola volta, da
riga di comando, con `gsutil cors set` — chiedi assistenza se serve); senza CORS l'export
funziona comunque, semplicemente senza le foto.

## File
- `index.html` — struttura della pagina
- `styles.css` — stile
- `gedcom.js` — lettura/scrittura GEDCOM 5.5.1
- `app.js` — modello dati, layout dell'albero, editor, salvataggio
- `firebase-config.js` — configurazione del progetto Firebase (Firestore, Auth, Storage)
- `firestore.rules` / `storage.rules` — regole di accesso: da incollare manualmente nella
  Firebase Console quando cambiano (vedi i commenti in cima ad ogni file)

## Note sul layout
- Carte **azzurre = maschi**, **rosa = femmine**; il puntino verde indica chi è in vita.
- I "suoceri/nonni acquisiti" (chi si è sposato nella famiglia) vengono mostrati sopra il
  rispettivo discendente.
- Una persona con **più unioni** compare con i partner affiancati (es. coniuge1 — persona —
  coniuge2); i figli di ciascuna unione scendono **solo** dalla coppia giusta, e un'unione
  senza figli resta un collegamento fra i due partner senza barra dei figli.
  (Le unioni successive non vengono attaccate a una coppia diversa da quella che li ha avuti.)
