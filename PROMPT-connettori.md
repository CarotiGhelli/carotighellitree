# Prompt — Risolvere i connettori che fanno sembrare tutti fratelli

Copia da qui in giù e incollalo.

---

Nel sito del mio albero genealogico (contesto tecnico completo in `PROMPT-migliorie.md`
e `PROMPT-visualizzazione.md` nella cartella `C:\Users\pietr\Desktop\CarotiGhelliTree`)
c'è ancora un problema GRAVE di leggibilità dei collegamenti che voglio risolto davvero.

## Il problema (guarda con attenzione)

In una riga di una generazione ci sono più famiglie affiancate, ciascuna con i propri
figli. Ogni famiglia disegna un "binario" orizzontale che collega la coppia di genitori
ai propri figli. Ma i binari di famiglie DIVERSE nella stessa riga corrono alla stessa
altezza (o quasi) e sono attaccati l'uno all'altro: **si leggono come UN'UNICA linea
orizzontale continua che attraversa tutta la riga**. Risultato: persone che NON sono
fratelli (figli di genitori diversi, più i loro coniugi sposati-dentro) sembrano tutti
appesi alla stessa linea, come se fossero un'unica famiglia.

Esempio concreto dal mio albero (vista con focus su "Carlo Caroti Ghelli"):
nella riga dei nipoti ci sono, uno accanto all'altro, i figli di Sergio, i figli di
Piero+Miranda (Enrico, Claudia) e i figli di Marcello+Enrica (Giulia, Lucia), ciascuno
col proprio coniuge. Sopra di loro c'è UNA riga orizzontale continua invece di tre
gruppi-famiglia distinti. Non si capisce chi è figlio di chi.

## Cosa NON ha funzionato finora (non riproporlo uguale)

- Assegnazione a "corsie" con altezze sfalsate solo se le famiglie distano >400px.
- Mettere i fratelli adiacenti al centro con i coniugi all'esterno.
Questi aiutano ma NON bastano: la riga continua a leggersi come una linea unica.

## L'obiettivo (non negoziabile)

Guardando un qualsiasi figlio, l'occhio deve poter risalire con una linea INEQUIVOCABILE
ai suoi (e solo ai suoi) genitori. Ogni famiglia deve essere un blocco visivamente
SEPARATO. Deve essere impossibile confondere i binari di due famiglie diverse.

Come lo ottieni è una tua scelta di design, ma deve reggere su un albero fitto (137
persone, 6 generazioni) e in tutte le viste (Famiglia, Ascendenti, Discendenti, Tutto).
Idee possibili (scegli/combina quella che funziona meglio, o proponi di meglio):

1. **Spazio bianco tra famiglie**: aumenta nettamente la distanza orizzontale tra i
   sottoalberi di genitori diversi (gap tra gruppi-fratelli molto maggiore del gap tra
   coniugi/fratelli della stessa famiglia), così i binari non si toccano mai e ci sono
   corridoi vuoti tra le famiglie.
2. **Stile connettore diverso**: invece del binario orizzontale condiviso, usa per ogni
   famiglia una parentesi/elbow che parte chiaramente dal punto centrale della coppia
   di genitori e si dirama SOLO verso i propri figli (linee che emanano da un unico
   punto, così è ovvia l'origine). Niente segmenti orizzontali lunghi condivisibili.
3. **Separazione verticale reale**: ogni famiglia su una sua altezza con abbastanza
   distanza da non allinearsi mai a quella accanto, con un raccordo verticale evidente
   dal genitore.
4. Eventualmente un leggero segno visivo per raggruppare i figli della stessa famiglia
   (es. un sottile arco/staffa sopra il gruppo di fratelli).

## Verifica (obbligatoria prima di pubblicare)

- Testa nell'anteprima locale sulla vista con focus "Carlo" e sulla vista "Tutto".
- Criterio automatico: per OGNI figlio visibile, la linea che sale deve arrivare ai suoi
  genitori senza che esista alcun segmento orizzontale condiviso/collineare con quello di
  un'altra famiglia entro un margine ampio (es. 200px). Verifica anche a occhio con uno
  screenshot: devono vedersi gruppi-famiglia separati, non una riga unica.
- Fai uno screenshot della vista "Carlo" DOPO la correzione e mostramelo per conferma.

## ⚠️ Regole critiche (sempre)

- L'anteprima scrive sul DB di PRODUZIONE: durante i test NON innescare mai `save()`
  (stub della scrittura + reload entro ~1s). Fai un backup del documento `trees/main`
  fuori dal repo prima di iniziare.
- Non rompere le funzioni esistenti (viste, focus, frecce +N, ricerca, editor, selezione,
  export, ecc.). Incrementa `?v=N` su css/js. Committa e pusha tu; Vercel pubblica.

Non fermarti a "0 coppie collinari" secondo una metrica: il criterio vero è che a occhio,
nello screenshot, le famiglie siano chiaramente separate. Se serve, allarga di parecchio
gli spazi tra famiglie e rimpicciolisci lo zoom di default.
