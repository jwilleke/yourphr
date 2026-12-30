import { Component, OnInit, ChangeDetectionStrategy } from '@angular/core';
import {ResourceFhir} from '../../models/fasten/resource_fhir';
import {FastenApiService} from '../../services/fasten-api.service';

// Patient Profile = the demographics of the Patient confirmed as the account holder, with a link to Care Team (/practitioners).
// Allergies and Immunizations live on their own pages (/allergies, /immunizations — #289), and the
// social history / SDOH findings, which are clinical records from providers, on /social-history (#1113).
@Component({
    selector: 'app-patient-profile',
    templateUrl: './patient-profile.component.html',
    styleUrls: ['./patient-profile.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class PatientProfileComponent implements OnInit {
  loading: Record<string, boolean> = {page: false}

  patient: ResourceFhir = null
  /** The connected source the shown Patient came from, so the page says whose record it is. */
  patientSourceLabel = ''

  constructor(
    private fastenApi: FastenApiService,
  ) { }

  ngOnInit(): void {
    this.loading['page'] = true

    // yourphr#888: only a Patient the person confirmed as themselves; none confirmed, the page asks.
    this.fastenApi.getSelfPatient().subscribe({
      next: ({patient, sourceLabel}) => {
        this.loading['page'] = false
        this.patient = patient
        this.patientSourceLabel = sourceLabel
      },
      error: () => {
        this.loading['page'] = false
      },
    })
  }

}
