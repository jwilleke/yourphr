import {ChangeDetectorRef, Component, EventEmitter, Input, OnInit, Output, ChangeDetectionStrategy} from '@angular/core';
import {FhirCardEditableComponentInterface} from '../../fhir-card/fhir-card-component-interface';
import {ImmunizationModel} from '../../../../../lib/models/resources/immunization-model';
import {TableRowItem} from '../../common/table/table-row-item';
import {contactRows} from '../../common/table/contact-rows';
import {Router, RouterModule} from '@angular/router';
import {PractitionerModel} from '../../../../../lib/models/resources/practitioner-model';
import {NgbCollapseModule} from "@ng-bootstrap/ng-bootstrap";

import {BadgeComponent} from "../../common/badge/badge.component";
import {TableComponent} from "../../common/table/table.component";
import { FastenDisplayModel } from 'src/lib/models/fasten/fasten-display-model';

@Component({
    imports: [NgbCollapseModule, BadgeComponent, TableComponent, RouterModule],
    selector: 'fhir-practitioner',
    templateUrl: './practitioner.component.html',
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrls: ['./practitioner.component.scss']
})
export class PractitionerComponent implements OnInit, FhirCardEditableComponentInterface {
  @Input() displayModel: PractitionerModel | null
  @Input() showDetails = true
  @Input() isCollapsed = false
  @Input() isEditable = false
    
  @Output() unlinkRequested: EventEmitter<FastenDisplayModel> = new EventEmitter<FastenDisplayModel>()
  @Output() editRequested: EventEmitter<FastenDisplayModel> = new EventEmitter<FastenDisplayModel>()

  tableData: TableRowItem[] = []

  constructor(public changeRef: ChangeDetectorRef, public router: Router) {}

  ngOnInit(): void {
    this.tableData = [
    {
      label: 'Gender',
      data: this.displayModel?.gender,
      enabled: !!this.displayModel?.gender,
    },
    // {
    //   label: 'Birth date',
    //   data: birthDate && <Date fhirData={birthDate} isBlack />,
    //   status: birthDate,
    // },
    // {
    //   label: 'Contact',
    //   data: isContactData && (
    //   <PatientContact
    //     name={contactData.name}
    //   relationship={contactData.relationship}
    //   />
    // ),
    //   status: isContactData,
    // },
  ];
    for(const idCoding of (this.displayModel?.identifier || [])){
      this.tableData.push({
        label: `Identifier (${idCoding.system})`,
        data: idCoding.display || idCoding.value,
        enabled: true,
      })
    }
    for (const qualification of (this.displayModel?.qualificationNames || [])) {
      this.tableData.push({label: 'Qualification', data: qualification, enabled: true})
    }
    for (const address of (this.displayModel?.address || [])) {
      const parts = [...(address?.line || []), address?.city, address?.state, address?.postalCode, address?.country].filter(Boolean)
      const data = parts.length ? parts.join(', ') : (address?.text || '')
      if (data) {
        this.tableData.push({label: 'Address', data, enabled: true})
      }
    }
    this.tableData.push(...contactRows(this.displayModel?.telecom))
  }
  markForCheck(){
    this.changeRef.markForCheck()
  }

  onUnlinkClicked() {
    this.unlinkRequested.emit(this.displayModel)
  }

  onEditClicked() {
    this.editRequested.emit(this.displayModel)
  }
}
