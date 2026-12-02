# Prompt — Sicurezza dei dati, salvataggio e prestazioni

Copia da qui in giù e incollalo in una nuova conversazione con Claude.

---

Sto lavorando al sito web del mio albero genealogico di famiglia. Ecco tutto il contesto:

## Il progetto

- **Cartella locale:** `C:\Users\pietr\Desktop\Programmi Claude\CarotiGhelliTree`
- **Stack:** HTML + CSS + JavaScript puri, senza framework e senza build step.
  - `index.html` — struttura della pagina (usa parametri `?v=N` sui file css/js per invalidare la cache: incrementali ad ogni modifica)
  - `styles.css` — stile
  - `gedcom.js` — import/export GEDCOM 5.5.1
  - `app.js` — modello dati, layout dell'albero, editor, sync Firestore
- **Deploy:** GitHub (`CarotiGhelli/carotighellitree`) → Vercel rideploya automaticamente ad ogni `git push` (~30 secondi). Puoi committare e pushare tu direttamente.
- **Database:** Firebase Firestore, progetto `carotighellitree`, documento unico `trees/main` con `{persons, families, seq, history}`. Sync in tempo reale via `onSnapshot`, senza login (regole aperte, vedi `firestore.rules`). La configurazione è in `firebase-config.js`.

## Modello dati

- `person = { id, first, last, sex:'M'|'F'|'U', birth, birthPlace, death, deathPlace, deceased, notes, photo }` (foto = dataURL jpeg compresso ~300px)
- `family = { id, husb, wife, children: [id...] }`
- Nell'albero reale ci sono ~140 persone e ~50 famiglie su 6+ generazioni. Il documento Firestore pesa oggi ~200 KB (limite Firestore: 1 MB per documento).

## ⚠️ REGOLE CRITICHE — da rispettare sempre

1. **L'anteprima locale scrive sul database di PRODUZIONE.** Non esiste un DB di test: qualsiasi `save()` dalla preview modifica i dati veri della mia famiglia. Non innescare mai salvataggi durante i test; prima di toccare la logica di salvataggio, rileggi le protezioni esistenti in `startListening()`/`save()`.
2. **Mai ri-seminare o sovrascrivere i dati** se una lettura Firestore sembra vuota: potrebbe essere la cache offline (c'è già una protezione con `snap.metadata.fromCache` — non rimuoverla).
3. Prima di modifiche rischiose, esporta un backup JSON dei dati (leggi `trees/main`, anche via REST: `https://firestore.googleapis.com/v1/projects/carotighellitree/databases/(default)/documents/trees/main?key=<apiKey in firebase-config.js>`, e salvalo in un file locale **fuori dal repo**).
4. I file di backup e i dati personali **non vanno committati** (vedi `.gitignore`).
5. Testa sempre nell'anteprima locale con verifiche funzionali prima di pushare. Se devi verificare operazioni che salvano, intercetta la scrittura (es. sostituisci temporaneamente `window.db.collection` con uno stub che risolve senza scrivere) e ricarica entro ~1s per annullare il `save()` con debounce (1200ms) prima che scriva col db reale.

## Problemi da risolvere, in ordine di priorità

### 1. Bug critico: la sincronizzazione si blocca dopo la prima modifica
In `app.js`, `saveTimer` (dichiarato riga ~15) viene impostato in `save()` con `setTimeout` ma **non viene mai rimesso a `null`** dopo che il salvataggio è avvenuto (né in caso di successo né in caso di errore). Il listener `startListening()` applica gli aggiornamenti in arrivo da Firestore solo `if (!saveTimer)`. Risultato: dopo la primissima modifica fatta da un dispositivo, quel dispositivo **smette per sempre di ricevere gli aggiornamenti fatti da altri**, finché non ricarica la pagina. Alla modifica successiva rischia di sovrascrivere col proprio stato locale (ormai vecchio) le modifiche altrui.
**Correggi:** rimetti `saveTimer = null` sia nel `.then()` che nel `.catch()` della promise di salvataggio (dopo `showToast`).

### 2. Scritture concorrenti senza controllo di versione
Ogni salvataggio fa un `.set()` che riscrive **l'intero documento** `trees/main`. Se due persone modificano quasi contemporaneamente da dispositivi diversi, vince l'ultima scrittura e l'altra si perde silenziosamente, senza nessun avviso.
**Correggi:** usa una `runTransaction` (o quantomeno confronta un campo di versione/`updatedAt` letto poco prima di scrivere) e, se il documento remoto è cambiato rispetto a quanto avevi letto per ultimo, avvisa l'utente invece di sovrascrivere silenziosamente.

### 3. Nessun backup automatico / nessun "Annulla"
Oggi l'unico modo per recuperare dati persi (bug di sync, doppio salvataggio, "Svuota" per errore) è un backup JSON manuale fatto in anticipo.
**Aggiungi:** ad ogni `save()` riuscito, scrivi anche una copia in una sottocollezione tipo `trees/main/versions/{timestamp}` (mantenendo solo le ultime N, es. 20, cancellando le più vecchie). Aggiungi un modo per vedere l'elenco delle versioni recenti (puoi usare/estendere la modale cronologia già esistente, `openHistory`) e un pulsante "Ripristina questa versione".

### 4. Protezione della scrittura debole
Le regole Firestore (`firestore.rules`) sono `allow read, write: if true`: chiunque abbia il link può leggere **e scrivere** direttamente sul database, bypassando completamente il PIN (che è solo un controllo lato client, in chiaro in `app.js` come `FAMILY_PIN`). Chiunque può anche leggere tutti i dati via REST con la sola apiKey pubblica.
**Migliora la protezione quanto è ragionevole senza introdurre un vero sistema di login complesso**, per esempio:
   - regole Firestore che validano almeno la forma del documento (rifiuta scritture che azzerano `persons`/`families` se il documento esistente ne aveva molti, per bloccare uno "Svuota" accidentale o malevolo lato server);
   - valuta Firebase Auth anonimo con un custom claim / codice verificato via Cloud Function, se non è troppo per questo progetto; se è troppo, spiega il trade-off e lascia il PIN client-side ma documenta chiaramente il limite nel README.
Fammi vedere le opzioni con i relativi compromessi prima di implementare quella definitiva: è un cambiamento delicato che tocca l'accesso di tutta la famiglia.

### 5. Limite dimensione foto
Le foto sono salvate come dataURL JPEG (~20-30 KB l'una) dentro allo stesso documento da 1 MB. Con 30-40 foto i salvataggi cominceranno a fallire, potenzialmente in modo silenzioso o con un errore poco chiaro.
**Correggi:** sposta le foto su Firebase Storage (o su una sottocollezione `trees/main/photos/{personId}` separata dal documento principale) e salva in `person.photo` solo l'URL/riferimento. Aggiungi anche un controllo esplicito che avvisi l'utente se il documento si avvicina al limite di 1 MB.

### 6. Toolbar mobile troppo invasiva
A 375px di larghezza la toolbar (`.toolbar`) occupa quasi 300px di altezza con tutti e 18 i pulsanti visibili in più righe.
**Migliora:** su schermi stretti (media query esistente ≤700px in `styles.css`), tieni visibili solo ricerca, modalità di visualizzazione e "+ Persona"; sposta Importa/Esporta GEDCOM, Backup/Ripristina, PNG e Svuota dentro un menu a comparsa (es. pulsante "⋯"). Mantieni "Svuota" ben separato/in fondo per evitare tocchi accidentali.

### 7. Altre migliorie minori (fai queste per ultime, solo se c'è tempo)
- Le date di nascita/morte sono testo libero: aggiungi un formato più guidato (o quantomeno una validazione/normalizzazione) così età e compleanni vengono calcolati più affidabilmente.
- Aggiungi data e luogo di matrimonio al modello `family` (serve anche per una futura funzione "anniversari").
- Aggiorna il `README.md`, che descrive ancora il salvataggio in `localStorage` invece che su Firestore.
- Valuta di dividere `app.js` (quasi 1800 righe) in moduli separati (layout, vista/focus, editor, sync) per rendere le prossime modifiche più sicure — solo se non introduce regressioni, è un refactor a basso rischio/alto valore ma va fatto con cautela.
- Valuta un parametro tipo `?db=test` che punti a `trees/test` invece di `trees/main`, per poter testare i salvataggi senza toccare i dati reali.

## Come lavorare

Procedi nell'ordine sopra elencato. Per ciascun punto: implementa, verifica nell'anteprima locale **senza scrivere sui dati veri** (vedi regole critiche sopra), poi committa con un messaggio chiaro. Fammi un breve riepilogo di cosa hai cambiato dopo ogni punto prima di passare al successivo, così posso fermarti se qualcosa non mi convince — soprattutto per il punto 4 (protezione della scrittura), che è il più delicato. Quando un punto è testato e confermato, pusha su GitHub così Vercel pubblica.
