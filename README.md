# Fiscal Calculator — Trade Republic

Application desktop (Electron) pour calculer la fiscalité française sur les investissements Trade Republic.

## Fonctionnalités

- **Import CSV** Trade Republic (drag & drop ou sélection)
- **Tableau de bord** : alertes "vous devez payer X€ avant le JJ/MM", régime optimal PFU vs barème
- **CTO** : calcul FIFO du PRU, PV/MV, dividendes, crypto (flat tax 30%), portefeuille actuel
- **PEA** : suivi de l'âge, exonération IR après 5 ans, dividendes exonérés
- **Résumé fiscal** : comparaison PFU vs barème progressif, MV reportables sur 10 ans
- Export CSV des résultats
- Données persistées en localStorage

## Installation

```bash
npm install
npm start
```

## Build

```bash
npm run build:mac   # macOS
npm run build:win   # Windows
```

## Format CSV Trade Republic

Colonnes attendues : `datetime`, `date`, `account_type`, `category`, `type`, `asset_class`, `name`, `symbol`, `shares`, `price`, `amount`, `fee`, `tax`, `currency`, `description`, `transaction_id`

## Avertissement

Cet outil est fourni à titre indicatif et ne constitue pas un conseil fiscal. Vérifiez les résultats avec un professionnel avant votre déclaration (formulaires 2042, 2074, 2086).
